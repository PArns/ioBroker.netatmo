/*
 * ioBroker adapter for Netatmo weather stations, Home Coach, cameras, doorbell, smoke and CO alarms
 * and Bubendorff shutters.
 */

import { migrateObjects } from './lib/migration';
import * as utils from '@iobroker/adapter-core';
import * as fs from 'node:fs';

import { NetatmoApi, type AuthArgs } from './lib/netatmoLib';
import { RequestBudget } from './lib/requestBudget';
import { NetatmoCoach } from './lib/netatmoCoach';
import { NetatmoStation } from './lib/netatmoStation';
import { NetatmoWelcome, type PresenceCommand } from './lib/netatmoWelcome';
import { NetatmoSmokedetector } from './lib/netatmoSmokedetector';
import { NetatmoCOSensor } from './lib/netatmoCOSensor';
import { NetatmoDoorBell } from './lib/netatmoDoorBell';
import { NetatmoBubendorff } from './lib/netatmoBubendorff';
import { PictureStore } from './lib/pictureStore';
import type { NetatmoAdapter, NetatmoPlace, ObjectDefinition, PollGroup } from './lib/types';

/** Weather station and Home Coach send new values to Netatmo about every 10 minutes */
const DEFAULT_UPLOAD_PERIOD = 10 * 60;
/** Shorter distances between two uploads are not used as upload period (e.g. a restart of the station) */
const MIN_UPLOAD_PERIOD = 4 * 60;
/** Waiting time after the expected upload, so the new values are surely available at Netatmo */
const UPLOAD_MARGIN = 60;
const DEFAULT_CLIENT_ID = '574ddd152baa3cf9598b46cd';
const DEFAULT_CLIENT_SECRET = '6e3UcBKp005k9N0tpwp69fGYECqOpuhtEE9sWJW';

/** Device types selected on the configuration page */
interface Scopes {
    netatmoWeather?: boolean;
    netatmoWelcome?: boolean;
    netatmoCoach?: boolean;
    netatmoSmokedetector?: boolean;
    netatmoCOSensor?: boolean;
    netatmoDoorBell?: boolean;
    netatmoBubendorff?: boolean;
}

/** Message of the configuration page to start the OAuth login */
interface OAuthStartMessage extends AuthArgs {
    scopes: Scopes & Record<string, unknown>;
    redirect_uri_base?: string;
}

/** Stored tokens (instance data directory) */
interface TokenFile {
    access_token?: string;
    refresh_token?: string;
    scope?: string;
    client_id?: string;
}

/** Native fields of the objects that switch a Netatmo value */
interface SwitchNative {
    homeId?: string;
    moduleId?: string;
    bridgeId?: string;
    field?: string;
    setValue?: ioBroker.StateValue;
    positionStep?: number | string;
}

/**
 * Compares two values deeply (own properties, same types).
 *
 * @param a first value
 * @param b second value
 * @returns true if both are equivalent
 */
function isEquivalent(a: any, b: any): boolean {
    if (a === null || a === undefined || b === null || b === undefined) {
        return a === b;
    }
    const aProps = Object.getOwnPropertyNames(a);
    const bProps = Object.getOwnPropertyNames(b);
    if (aProps.length !== bProps.length) {
        return false;
    }
    for (const propName of aProps) {
        if (typeof a[propName] !== typeof b[propName]) {
            return false;
        }
        if (typeof a[propName] === 'object') {
            if (!isEquivalent(a[propName], b[propName])) {
                return false;
            }
        } else if (a[propName] !== b[propName]) {
            return false;
        }
    }
    return true;
}

/**
 * Hides the access data of the OAuth messages, so they do not end up in the log.
 *
 * @param args values of the configuration page or of the OAuth callback
 * @returns copy for the log
 */
function maskSecrets(args: Partial<AuthArgs> | null | undefined): Record<string, unknown> {
    const masked: Record<string, unknown> = { ...args };
    for (const key of ['client_secret', 'code', 'access_token', 'refresh_token']) {
        if (masked[key]) {
            masked[key] = '***';
        }
    }
    return masked;
}

/**
 * Polling groups of the selected device types.
 *
 * @param config instance configuration (or the values from the configuration page)
 * @returns groups
 */
function activeGroups(config: Scopes): PollGroup[] {
    const groups: PollGroup[] = [];
    config.netatmoWeather && groups.push('weather');
    config.netatmoCoach && groups.push('coach');
    if (
        config.netatmoWelcome ||
        config.netatmoSmokedetector ||
        config.netatmoCOSensor ||
        config.netatmoDoorBell ||
        config.netatmoBubendorff
    ) {
        groups.push('home');
    }
    return groups;
}

/** Netatmo adapter instance. All state of an instance lives here: in compact mode several instances share the process. */
class Netatmo extends utils.Adapter implements NetatmoAdapter {
    pictureStore: PictureStore | null = null;

    private api: NetatmoApi | null = null;
    private budget: RequestBudget | null = null;
    /** next polling per group */
    private readonly pollTimers: Partial<Record<PollGroup, ioBroker.Timeout | undefined | null>> = {};
    /** elevation Netatmo reported for the station */
    private netatmoElevation: { value: number; name: string } | null = null;
    /** Text of the last logged polling plan */
    private lastPlanText = '';
    /** Last upload time (last_status_store, seconds) and learned upload period per poll group */
    private readonly uploadTimes: Partial<Record<PollGroup, { last: number; period: number }>> = {};
    /** Interval planned at the last update per poll group (ms) */
    private readonly plannedIntervals: Partial<Record<PollGroup, number>> = {};

    private coach: NetatmoCoach | null = null;
    private station: NetatmoStation | null = null;
    private welcome: NetatmoWelcome | null = null;
    private smokedetector: NetatmoSmokedetector | null = null;
    private cosensor: NetatmoCOSensor | null = null;
    private doorbell: NetatmoDoorBell | null = null;
    private bubendorff: NetatmoBubendorff | null = null;

    private readonly storedOAuthData: Record<string, OAuthStartMessage> = {};
    private dataDir = '';
    private stopped = false;
    /** object definitions written last, see extendOrSetObjectNotExistsAsync */
    private readonly extendedObjects: Record<string, ObjectDefinition> = {};
    /** last value Netatmo reported per switchable state */
    private readonly deviceValues = new Map<string, ioBroker.StateValue>();
    /** newest command per switchable state that Netatmo has not answered yet */
    private readonly runningCommands = new Map<string, ioBroker.State>();

    /**
     * @param options adapter options
     */
    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({
            ...options,
            name: 'netatmo',
        });
        this.on('ready', () => this.onReady().catch(err => this.log.error(`Cannot start: ${err.message}`)));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('message', this.onMessage.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    /**
     * Creates or extends an object, but only if it differs from the definition written last.
     *
     * @param id object ID relative to the namespace
     * @param obj object definition
     * @param options options for extendObject
     * @returns result of extendObject, undefined if nothing changed
     */
    async extendOrSetObjectNotExistsAsync(
        id: string,
        obj: ObjectDefinition,
        options?: ioBroker.ExtendObjectOptions,
    ): Promise<unknown> {
        if (!this.extendedObjects[id]) {
            this.log.debug(`Initially Check/Extend object ${id} ...`);
            this.extendedObjects[id] = JSON.parse(JSON.stringify(obj));
            return options ? this.extendObjectAsync(id, obj, options) : this.extendObjectAsync(id, obj);
        }
        if (!isEquivalent(this.extendedObjects[id], obj)) {
            this.log.debug(
                `Update object ${id} ...${JSON.stringify(this.extendedObjects[id])} => ${JSON.stringify(obj)}`,
            );
            this.extendedObjects[id] = JSON.parse(JSON.stringify(obj));
            return options ? this.extendObjectAsync(id, obj, options) : this.extendObjectAsync(id, obj);
        }
        return undefined;
    }

    /**
     * Forgets the definitions of a deleted object and its children, so they are created again if needed.
     *
     * @param id object ID with or without namespace
     */
    forgetObjects(id: string): void {
        if (id.startsWith(`${this.namespace}.`)) {
            id = id.substring(this.namespace.length + 1);
        }
        for (const key of Object.keys(this.extendedObjects)) {
            if (key === id || key.startsWith(`${id}.`)) {
                delete this.extendedObjects[key];
            }
        }
    }

    /**
     * Writes the value of a switchable state as reported by Netatmo and remembers it: it is written again
     * if a command is rejected.
     *
     * @param id state ID relative to the namespace
     * @param val value from Netatmo
     */
    async setDeviceValue(id: string, val: ioBroker.StateValue): Promise<void> {
        this.deviceValues.set(id, val);
        await this.setStateAsync(id, { val, ack: true });
    }

    /**
     * Netatmo reported no value for a switchable state, e.g. because the device is offline. A command that
     * is still open was not carried out then and gets the last known value.
     *
     * @param id state ID relative to the namespace
     */
    async handleMissingDeviceValue(id: string): Promise<void> {
        const state = await this.getStateAsync(id);
        if (!state) {
            return;
        }
        if (state.ack) {
            // offline since the start: the confirmed value of the last run is the last known one
            if (!this.deviceValues.has(id)) {
                this.deviceValues.set(id, state.val);
            }
        } else if (!this.runningCommands.has(id)) {
            await this.restoreDeviceValue(id);
        }
    }

    /**
     * Replaces the value of a command that was not carried out by the last value Netatmo reported.
     *
     * @param id state ID relative to the namespace
     */
    private async restoreDeviceValue(id: string): Promise<void> {
        await this.setStateAsync(id, { val: this.deviceValues.get(id) ?? null, ack: true });
    }

    /**
     * Elevation for the dew point: entered value or the one Netatmo reports for the station.
     *
     * @param place place of the station from Netatmo
     * @param name name of the station
     * @returns elevation in meters
     */
    getElevation(place: NetatmoPlace | undefined, name?: string): number {
        if (place && typeof place.altitude === 'number') {
            this.netatmoElevation = { value: place.altitude, name: name || '' };
        }
        if (this.config.location_elevation_manual || !place || typeof place.altitude !== 'number') {
            return Number(this.config.location_elevation);
        }
        return place.altitude;
    }

    /**
     * Remembers when a weather station or Home Coach last sent its values to Netatmo, so the next update
     * can be timed right after the next upload. The upload period is learned from the data.
     *
     * @param group poll group (weather or coach)
     * @param storeTime last_status_store of the device in seconds
     */
    reportUploadTime(group: PollGroup, storeTime: number): void {
        if (!storeTime) {
            return;
        }
        const entry = this.uploadTimes[group] || (this.uploadTimes[group] = { last: 0, period: 0 });
        if (storeTime <= entry.last) {
            return;
        }
        const diff = entry.last ? storeTime - entry.last : 0;
        // the shortest regular distance is the upload period; longer ones mean missed uploads
        if (diff >= MIN_UPLOAD_PERIOD && (!entry.period || diff < entry.period)) {
            entry.period = diff;
        }
        entry.last = storeTime;

        // the timer was set before the answer arrived: place it after the next upload right away
        const timer = this.pollTimers[group];
        const planned = this.plannedIntervals[group];
        if (timer && planned && !this.stopped) {
            this.clearTimeout(timer);
            this.pollTimers[group] = this.setTimeout(() => this.pollGroup(group), this.alignedDelay(group, planned));
        }
    }

    /**
     * Commands of the configuration page and of scripts (sendTo).
     *
     * @param obj message
     */
    private onMessage(obj: ioBroker.Message): void {
        if (!obj) {
            return;
        }
        if (obj.command === 'send') {
            obj.command = obj.message as string;
            obj.message = null;
        }
        const reply = (answer: Record<string, unknown>): void => {
            obj.callback && this.sendTo(obj.from, obj.command, answer, obj.callback);
        };

        switch (obj.command) {
            case 'setAway':
            case 'setHome': {
                if (!this.welcome) {
                    const err = 'Cameras are not enabled in the instance settings or not connected yet';
                    this.log.warn(`Cannot execute ${obj.command}: ${err}`);
                    reply({ err, res: [] });
                    break;
                }
                const data = obj.message as PresenceCommand;
                void (obj.command === 'setAway' ? this.welcome.setAway(data) : this.welcome.setHome(data)).then(res =>
                    reply(res),
                );
                break;
            }
            case 'deletePictures': {
                const store = this.pictureStore || new PictureStore(this, 1);
                Promise.all([store.clear(), this.getSystemLanguage()]).then(
                    ([count, lang]) =>
                        reply({ result: lang === 'de' ? `${count} Bilder gelöscht` : `${count} pictures deleted` }),
                    err => reply({ error: err.message }),
                );
                break;
            }
            case 'getRequestPlan':
                void this.getRequestPlan(obj.message as Scopes & { id?: string; secret?: string }).then(text =>
                    reply({ text }),
                );
                break;
            case 'getElevation':
                void this.getSystemLanguage().then(lang => {
                    const de = lang === 'de';
                    const elevation = this.netatmoElevation;
                    const text = elevation
                        ? `${elevation.value} m${elevation.name ? ` – ${elevation.name}` : ''}`
                        : de
                          ? 'noch nicht bekannt'
                          : 'not known yet';
                    reply({ text });
                });
                break;
            case 'getOAuthStartLink':
                this.onOAuthStart(obj.message as OAuthStartMessage, reply);
                break;
            case 'oauth2Callback':
                this.onOAuthCallback(obj.message as AuthArgs & { error?: string }, reply);
                break;
            default:
                this.log.warn(`Unknown command: ${obj.command}`);
                reply({ error: `Unknown command: ${obj.command}` });
                break;
        }
    }

    /**
     * Start of the OAuth login: answers the link to the Netatmo login page.
     *
     * @param args values of the configuration page
     * @param reply answer to the configuration page
     */
    private onOAuthStart(args: OAuthStartMessage, reply: (answer: Record<string, unknown>) => void): void {
        this.log.debug(`Received OAuth start message: ${JSON.stringify(maskSecrets(args))}`);
        if (!this.api) {
            reply({ error: 'The instance is starting, please try again in a few seconds.' });
            return;
        }
        args.scope = this.getScopeList(args.scopes, !!(args.client_id && args.client_secret));
        if (!args.client_id || !args.client_secret) {
            if (args.client_id || args.client_secret) {
                this.log.warn(`Only one of client_id or client_secret was set, using default values!`);
            }
            args.client_id = DEFAULT_CLIENT_ID;
            args.client_secret = DEFAULT_CLIENT_SECRET;
        }
        let base = args.redirect_uri_base || '';
        if (!base.endsWith('/')) {
            base += '/';
        }
        args.redirect_uri = `${base}oauth2_callbacks/${this.namespace}/`;
        delete args.redirect_uri_base;
        this.log.debug(`Get OAuth start link data: ${JSON.stringify(maskSecrets(args))}`);
        const redirectData = this.api.getOAuth2AuthenticateStartLink(args);
        this.storedOAuthData[redirectData.state] = args;

        this.log.debug(`Get OAuth start link: ${redirectData.url}`);
        reply({ openUrl: redirectData.url });
    }

    /**
     * Netatmo redirected back after the login: get the tokens and store them.
     *
     * @param args answer of Netatmo (code and state)
     * @param reply answer to the callback page
     */
    private onOAuthCallback(
        args: AuthArgs & { error?: string },
        reply: (answer: Record<string, unknown>) => void,
    ): void {
        this.log.debug(`OAuthRedirectReceived: ${JSON.stringify(maskSecrets(args))}`);

        if (!args.state || !args.code) {
            this.log.warn(`Error on OAuth callback: ${JSON.stringify(maskSecrets(args))}`);
            if (args.error) {
                reply({ error: `Netatmo error: ${args.error}. Please try again.` });
            } else {
                reply({ error: `Netatmo invalid response: ${JSON.stringify(args)}. Please try again.` });
            }
            return;
        }

        const storedArgs = this.storedOAuthData[args.state];
        if (!storedArgs || !this.api) {
            this.log.warn('OAuth callback with unknown state, please start the authentication again');
            reply({ error: 'Unknown or expired OAuth state. Please try again.' });
            return;
        }
        const api = this.api;

        api.authenticate(args).then(
            () => {
                delete this.storedOAuthData[args.state!];
                const native: Record<string, unknown> = storedArgs.scopes;
                if (api.client_id !== DEFAULT_CLIENT_ID) {
                    native.id = api.client_id;
                    // encryptedNative: js-controller only decrypts, the adapter must store encrypted
                    native.secret = this.encrypt(api.client_secret);
                }

                const tokenData: TokenFile = {
                    access_token: api.access_token,
                    refresh_token: api.refresh_token,
                    scope: api.scope,
                    client_id: api.client_id,
                };
                try {
                    this.log.info(`Save OAuth data (scope: ${tokenData.scope})`);
                    fs.writeFileSync(`${this.dataDir}/tokens.json`, JSON.stringify(tokenData), 'utf8');
                } catch (err) {
                    this.log.error(`Cannot write token file: ${err}`);
                }

                reply({ result: 'Tokens updated successfully.' });

                this.log.info('Update data in adapter configuration ... restarting ...');
                void this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, { native });
            },
            err => {
                this.log.error(`OAuthRedirectReceived: ${err}`);
                reply({ error: `Error getting new tokens from Netatmo: ${err}. Please try again.` });
            },
        );
    }

    /**
     * Stops all timers and device modules.
     *
     * @param callback called when done
     */
    private onUnload(callback: () => void): void {
        try {
            this.stopped = true;
            this.cleanupResources();
            this.api && this.api.stop();
            this.budget && void this.budget.stop();
            void this.setState('info.connection', { val: false, ack: true });
            this.log.info('cleaned everything up...');
            callback();
        } catch {
            callback();
        }
    }

    /**
     * Switching values (camera monitoring, shutter position, ...) are sent to Netatmo.
     *
     * @param id state ID
     * @param state new state
     */
    private onStateChange(id: string, state: ioBroker.State | null | undefined): void {
        this.log.debug(`stateChange ${id} ${JSON.stringify(state)}`);
        if (!state || state.ack || !this.api || !id.startsWith(`${this.namespace}.`)) {
            return;
        }
        id = id.substring(this.namespace.length + 1);
        this.handleCommand(this.api, id, state).catch(err => this.log.error(`Cannot set state ${id}: ${err.message}`));
    }

    /**
     * Sends a command to Netatmo. If it is rejected, the state gets the last value of the device again.
     *
     * @param api Netatmo API
     * @param id state ID relative to the namespace
     * @param state new state
     */
    private async handleCommand(api: NetatmoApi, id: string, state: ioBroker.State): Promise<void> {
        const known = this.extendedObjects[id];
        let native = known && (known.native as SwitchNative | undefined);
        this.runningCommands.set(id, state);
        try {
            if (!known) {
                // not written since the start, e.g. a camera that is offline: the stored object has the IDs
                const obj = await this.getObjectAsync(id);
                native = obj && obj.type === 'state' && obj.common.write ? (obj.native as SwitchNative) : undefined;
                // Buttons: every press counts, a widget may already have written false on release in the meantime
                if (this.stopped || (native?.setValue === undefined && this.runningCommands.get(id) !== state)) {
                    return;
                }
            }
            if (!native || !native.homeId) {
                return;
            }
            // Only the press of a button is a command, push button widgets also write false on release
            const pressed = state.val === true || state.val === 'true' || state.val === 1;
            if (native.setValue !== undefined && !pressed) {
                return;
            }
            const { homeId, moduleId, field } = native;
            this.log.debug(`set state for field ${field}`);
            let value = native.setValue !== undefined ? native.setValue : state.val;
            // Round shutter positions to the step reported by Netatmo. Only for 0..100, the special values
            // -1 (stop) and -2 (jalousie) stay unchanged (#281).
            const step = Number(native.positionStep);
            if (step > 1 && typeof value === 'number' && value >= 0) {
                value = Math.min(100, Math.round(value / step) * step);
            }
            try {
                // objects of a device type that was switched off in the settings stay, nobody would confirm the value
                if (!(field === 'target_position' ? this.bubendorff : this.welcome)) {
                    throw new Error('the device type is not enabled in the instance settings');
                }
                await api.setState(homeId, moduleId || '', field || '', value, native.bridgeId);
            } catch (err) {
                this.log.error(`Cannot set state ${id}: ${err.message}`);
                // Buttons have no value to confirm. After a newer command only the result of that one counts.
                if (native.setValue === undefined && !this.stopped && this.runningCommands.get(id) === state) {
                    await this.restoreDeviceValue(id);
                }
                return;
            }
            this.log.debug(`State ${id} set successfully`);
            // update data if set was successful
            this.welcome && this.welcome.situativeUpdate(homeId, moduleId);
            this.bubendorff && this.bubendorff.situativeUpdate(homeId, moduleId);
        } finally {
            if (this.runningCommands.get(id) === state) {
                this.runningCommands.delete(id);
            }
        }
    }

    /** Stops the polling and the device modules. */
    private cleanupResources(): void {
        try {
            for (const group of Object.keys(this.pollTimers) as PollGroup[]) {
                const timer = this.pollTimers[group];
                timer && this.clearTimeout(timer);
                this.pollTimers[group] = null;
            }

            this.station && this.station.finalize();
            this.coach && this.coach.finalize();
            this.welcome && this.welcome.finalize();
            this.smokedetector && this.smokedetector.finalize();
            this.cosensor && this.cosensor.finalize();
            this.doorbell && this.doorbell.finalize();
            this.bubendorff && this.bubendorff.finalize();
        } catch {
            // ignore
        }
    }

    /**
     * OAuth scopes of the selected device types. Device types that need an own Netatmo app are switched off
     * without one.
     *
     * @param scopes selected device types (changed if a type is not possible)
     * @param individualCredentials an own Netatmo app is configured
     * @returns scopes separated by spaces
     */
    private getScopeList(scopes: Scopes, individualCredentials: boolean): string {
        let scope = '';

        if (scopes.netatmoCoach) {
            scope += ' read_homecoach';
        }

        if (scopes.netatmoWelcome) {
            scope += ' read_camera read_presence';

            if (individualCredentials) {
                scope += ' access_camera access_presence write_camera write_presence';
            } else {
                this.log.info(`Welcome & Presence support limited because no individual ID/Secret provided.`);
            }
        }

        if (scopes.netatmoSmokedetector) {
            if (individualCredentials) {
                scope += ' read_smokedetector';
            } else {
                this.log.warn(`Smoke detector only supported with individual ID/Secret. Disabling!`);
                scopes.netatmoSmokedetector = false;
            }
        }

        if (scopes.netatmoCOSensor) {
            if (individualCredentials) {
                scope += ' read_carbonmonoxidedetector';
            } else {
                this.log.warn(`CO sensor only supported with individual ID/Secret. Disabling!`);
                scopes.netatmoCOSensor = false;
            }
        }

        if (scopes.netatmoDoorBell) {
            if (individualCredentials) {
                scope += ' read_doorbell access_doorbell';
            } else {
                this.log.warn(`Doorbell only supported with individual ID/Secret. Disabling!`);
                scopes.netatmoDoorBell = false;
            }
        }

        if (scopes.netatmoBubendorff) {
            scope += ' read_bubendorff write_bubendorff';
        }

        // If nothing is set, activate at least the Weatherstation
        if (!(
            scopes.netatmoCoach ||
            scopes.netatmoWeather ||
            scopes.netatmoWelcome ||
            scopes.netatmoSmokedetector ||
            scopes.netatmoCOSensor ||
            scopes.netatmoDoorBell ||
            scopes.netatmoBubendorff
        )) {
            this.log.info('No product was chosen, using Weather station as default!');
            scopes.netatmoWeather = true;
        }

        if (scopes.netatmoWeather) {
            scope += ' read_station';
        }

        return scope.trim();
    }

    /**
     * Since 4.3.0 the client secret is stored encrypted (encryptedNative). Up to 4.2 it was stored as plain
     * text, and js-controller would now "decrypt" that plain text into garbage. Netatmo client secrets only
     * contain letters and digits, encrypted values never do (they contain "$/" and ":" or binary characters),
     * so a plain secret is recognized reliably and encrypted once. The legacy username/password of the
     * login switched off by Netatmo in 2022 are removed from the configuration at the same time.
     * Writing the instance object restarts the adapter.
     *
     * @returns true if the configuration was changed (the adapter restarts)
     */
    private async migrateCredentials(): Promise<boolean> {
        const objId = `system.adapter.${this.namespace}`;
        const obj = await this.getForeignObjectAsync(objId);
        if (!obj || !obj.native) {
            return false;
        }
        const native = obj.native;
        let changed = false;
        if (typeof native.secret === 'string' && /^[A-Za-z0-9]+$/.test(native.secret)) {
            native.secret = this.encrypt(native.secret);
            changed = true;
            this.log.info('Client secret is stored encrypted from now on');
        }
        for (const key of ['username', 'password']) {
            if (key in native) {
                delete native[key];
                changed = true;
            }
        }
        if (changed) {
            await this.setForeignObjectAsync(objId, obj);
        }
        return changed;
    }

    /** Start of the instance: configuration, stored tokens and login. */
    private async onReady(): Promise<void> {
        void this.setState('info.connection', { val: false, ack: true });

        try {
            await migrateObjects(this);
        } catch (err) {
            this.log.warn(`Cannot update the objects to version 5: ${err.message}`);
        }

        let id = DEFAULT_CLIENT_ID;
        let secret = DEFAULT_CLIENT_SECRET;
        let individualCredentials = false;
        let access_token: string | undefined;
        let refresh_token: string | undefined;

        if (await this.migrateCredentials()) {
            return;
        }

        if (this.config.id && this.config.secret) {
            id = this.config.id;
            secret = this.config.secret;
            individualCredentials = true;
            this.log.debug(`Use individual ID/Secret`);
        }

        const scope = this.getScopeList(this.config, individualCredentials);

        this.dataDir = utils.getAbsoluteInstanceDataDir(this);

        try {
            if (!fs.existsSync(this.dataDir)) {
                fs.mkdirSync(this.dataDir);
            }
            if (fs.existsSync(`${this.dataDir}/tokens.json`)) {
                const tokens: TokenFile = JSON.parse(fs.readFileSync(`${this.dataDir}/tokens.json`, 'utf8'));
                if (tokens.client_id !== id) {
                    this.log.info(
                        `Stored tokens belong to the different client ID ${tokens.client_id} and not to the configured ID ... deleting`,
                    );
                    fs.unlinkSync(`${this.dataDir}/tokens.json`);
                } else {
                    access_token = tokens.access_token;
                    refresh_token = tokens.refresh_token;
                    this.log.info(`Using stored tokens to initialize (scope: ${tokens.scope})`);
                }
                if (tokens.scope !== scope) {
                    this.log.info(
                        `Stored tokens have different scope ${tokens.scope} and not the configured scope ${scope} ... If you miss data please authenticate again!`,
                    );
                }
            }
        } catch (err) {
            this.log.error(`Error reading stored tokens: ${err.message}`);
        }

        this.config.cleanup_interval = parseInt(String(this.config.cleanup_interval), 10);

        // The update interval is no longer configured, it is planned from the request budget
        // (lib/requestBudget.ts, Netatmo limit of 100 requests per user and hour from March 2027).
        const minCleanupInterval = individualCredentials ? 5 : 20;
        if (isNaN(this.config.cleanup_interval) || this.config.cleanup_interval < minCleanupInterval) {
            this.log.warn(`Invalid cleanup interval "${this.config.cleanup_interval}", fallback to 60 minutes`);
            this.config.cleanup_interval = 60;
        }

        this.config.unknown_person_time = this.config.unknown_person_time || 24;

        this.config.location_elevation = Number(this.config.location_elevation) || 0;
        if (this.config.location_elevation_manual === undefined || this.config.location_elevation_manual === null) {
            // Up to 4.0.0 there was only the field "elevation" (default 0). An entered value stays manual,
            // 0 means: take the elevation from Netatmo. Saved once in the configuration (restarts the
            // instance once), so the checkbox on the configuration page matches.
            // Deliberately no default in io-package.json: js-controller adds new native defaults on update,
            // then old and new configurations could not be told apart.
            const manual = this.config.location_elevation !== 0;
            this.log.info(
                `Elevation is ${manual ? `kept as entered (${this.config.location_elevation} m)` : 'taken from Netatmo'} from now on`,
            );
            await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
                native: { location_elevation_manual: manual },
            });
            return;
        }

        const auth: AuthArgs = {
            client_id: id,
            client_secret: secret,
            scope,
        };
        if (refresh_token) {
            auth.access_token = access_token;
            auth.refresh_token = refresh_token;
        }

        this.budget = new RequestBudget(this, { shared: !individualCredentials });
        await this.budget.init();

        const api = new NetatmoApi(this, this.budget);
        this.api = api;

        api.on('error', err => {
            this.log.warn(`API Error: ${err.message}`);
        });
        api.on('warning', err => {
            this.log.info(`API Warning: ${err.message}`);
        });
        api.on('access_token', () => {
            this.log.debug('Access token updated');
        });
        api.on('refresh_token', () => {
            this.log.debug('Refresh token updated, saving tokens');
            const tokenData: TokenFile = {
                access_token: api.access_token,
                refresh_token: api.refresh_token,
                scope: api.scope,
                client_id: api.client_id,
            };
            try {
                fs.writeFileSync(`${this.dataDir}/tokens.json`, JSON.stringify(tokenData), 'utf8');
            } catch (err) {
                this.log.error(`Cannot write token file: ${err}`);
            }
        });
        api.on('authenticated', () => {
            if (this.stopped) {
                return;
            }
            this.log.info(
                `Successfully authenticated with Netatmo ${api.client_id === DEFAULT_CLIENT_ID ? 'with general ioBroker client' : `with individual client-ID ${api.client_id}`}`,
            );

            this.cleanupResources();
            this.initialize(api);
            void this.subscribeStatesAsync('*');
        });

        this.log.info(
            `Authenticating with Netatmo ${auth.client_id === DEFAULT_CLIENT_ID ? 'using general ioBroker client' : `using individual client-ID ${auth.client_id}`}`,
        );
        api.authenticate(auth).catch(() => {
            // reported by the 'error' event
        });
    }

    /**
     * Creates the device modules of the selected types and starts the polling.
     *
     * @param api Netatmo API
     */
    private initialize(api: NetatmoApi): void {
        if (this.config.netatmoCoach) {
            this.coach = new NetatmoCoach(api, this);
        }
        if (this.config.netatmoWeather) {
            this.station = new NetatmoStation(api, this);
        }
        // picture links of Netatmo expire after a few hours, the store keeps the pictures (#312)
        const picturesKeep = this.config.picturesKeep;
        this.pictureStore = new PictureStore(
            this,
            picturesKeep === undefined || picturesKeep === null || picturesKeep === '' ? 1 : picturesKeep,
        );
        if (this.config.netatmoWelcome) {
            this.welcome = new NetatmoWelcome(api, this);
            this.welcome.init();
        }
        if (this.config.netatmoSmokedetector) {
            this.smokedetector = new NetatmoSmokedetector(api, this);
            this.smokedetector.init();
        }
        if (this.config.netatmoCOSensor) {
            this.cosensor = new NetatmoCOSensor(api, this);
            this.cosensor.init();
        }
        if (this.config.netatmoDoorBell) {
            this.doorbell = new NetatmoDoorBell(api, this);
            this.doorbell.init();
        }
        if (this.config.netatmoBubendorff) {
            this.bubendorff = new NetatmoBubendorff(api, this);
        }

        for (const group of activeGroups(this.config)) {
            this.pollGroup(group);
        }
    }

    /**
     * Polls one group and plans its next polling from the request budget.
     * Instead of fixed intervals the next update is planned after each update: from March 2027
     * Netatmo allows only 100 requests per user and hour, and switching and restarts use them too.
     * The products of the group "home" are updated at the same time, netatmoLib combines them into
     * one update (homedataExtended).
     *
     * @param group poll group
     */
    private pollGroup(group: PollGroup): void {
        this.pollTimers[group] = null;
        const budget = this.budget;
        const api = this.api;
        if (this.stopped || !budget || !api) {
            return;
        }
        const budgetDelay = budget.waitTime();
        if (budgetDelay > 0) {
            this.log.debug(`Request budget used up, next ${group} update in ${Math.round(budgetDelay / 1000)} s`);
            this.pollTimers[group] = this.setTimeout(() => this.pollGroup(group), budgetDelay);
            return;
        }

        budget.recordCycle(group);
        api.poll(group, () => {
            if (group === 'weather') {
                this.station && this.station.requestUpdateWeatherStation();
            } else if (group === 'coach') {
                this.coach && this.coach.requestUpdateCoachStation();
            } else {
                this.welcome && void this.welcome.requestUpdateIndoorCamera();
                this.smokedetector && void this.smokedetector.requestUpdateSmokedetector();
                this.cosensor && void this.cosensor.requestUpdateCOSensor();
                this.doorbell && void this.doorbell.requestUpdateDoorBell();
                this.bubendorff && void this.bubendorff.requestUpdateBubendorff();
            }
        });

        const plan = budget.plan(activeGroups(this.config));
        void budget.publish(plan);
        const text = RequestBudget.describe(plan.intervals, 'en');
        if (text !== this.lastPlanText) {
            const message = `Netatmo requests in the last hour: ${plan.used} (at most ${plan.cap}). Polling: ${text}`;
            this.lastPlanText ? this.log.debug(message) : this.log.info(message);
            this.lastPlanText = text;
        }
        const interval = (plan.intervals[group] || 0) * 60 * 1000;
        this.plannedIntervals[group] = interval;
        this.pollTimers[group] = this.setTimeout(() => this.pollGroup(group), this.alignedDelay(group, interval));
    }

    /**
     * Delay until the next update of a group. For weather station and Home Coach the update is placed
     * shortly after the next expected upload of the device: polling at a fixed rhythm could fetch the
     * values up to 10 minutes late, with the same number of requests.
     *
     * @param group poll group
     * @param interval planned interval in ms
     * @returns delay in ms
     */
    private alignedDelay(group: PollGroup, interval: number): number {
        const entry = this.uploadTimes[group];
        if (!entry || !entry.last) {
            return interval;
        }
        const period = (entry.period || DEFAULT_UPLOAD_PERIOD) * 1000;
        const now = Date.now();
        // not earlier than the planned interval allows (minus one upload period), at least 30 s from now
        const earliest = now + Math.max(interval - period, 0) + 30 * 1000;
        let next = (entry.last + UPLOAD_MARGIN) * 1000 + period;
        if (next < earliest) {
            next += Math.ceil((earliest - next) / period) * period;
        }
        return next - now;
    }

    /**
     * @returns language of the ioBroker system, default 'en'
     */
    private async getSystemLanguage(): Promise<string> {
        try {
            const sys = await this.getForeignObjectAsync('system.config');
            return (sys && sys.common && sys.common.language) || 'en';
        } catch {
            return 'en';
        }
    }

    /**
     * Text for the configuration page: requests of the last hour and the planned intervals.
     *
     * @param config values from the configuration page (device types, id, secret)
     * @returns text
     */
    private async getRequestPlan(config: (Scopes & { id?: string; secret?: string }) | null): Promise<string> {
        const lang = await this.getSystemLanguage();
        const de = lang === 'de';
        if (!this.budget) {
            return de ? 'Noch keine Daten, die Instanz startet gerade.' : 'No data yet, the instance is starting.';
        }
        config = config || {};
        const shared = !(config.id && config.secret);
        const plan = this.budget.plan(activeGroups(config), undefined, shared);
        const c = this.budget.counts();
        const limit = RequestBudget.NETATMO_LIMIT;
        if (de) {
            return (
                `Letzte Stunde: ${c.total} von ${limit} Abfragen an Netatmo (Daten ${c.polling} · Schalten/Sonstiges ${c.other} · Anmeldung ${c.auth}). ` +
                `Geplant: ${RequestBudget.describe(plan.intervals, 'de')} – zusammen ca. ${plan.polling} pro Stunde. ` +
                `Der Adapter nutzt höchstens ${plan.cap}; wird viel geschaltet, fragt er automatisch seltener ab.`
            );
        }
        return (
            `Last hour: ${c.total} of ${limit} requests to Netatmo (data ${c.polling} · switching/other ${c.other} · login ${c.auth}). ` +
            `Planned: ${RequestBudget.describe(plan.intervals, 'en')} – about ${plan.polling} per hour. ` +
            `The adapter uses at most ${plan.cap}; when you switch a lot, it polls less often automatically.`
        );
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new Netatmo(options);
} else {
    // otherwise start the instance directly
    (() => new Netatmo())();
}
