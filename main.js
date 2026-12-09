/* jshint -W097 */
/* jshint strict: false */
/* jslint node: true */
'use strict';

const adapterName = require('./package.json').name.split('.').pop();
const utils = require('@iobroker/adapter-core');
const fs = require('node:fs');

const createNetatmoLib = require('./lib/netatmoLib');

const RequestBudget = require('./lib/requestBudget');
const NetatmoCoach = require('./lib/netatmoCoach');
const NetatmoStation = require('./lib/netatmoStation');
const NetatmoWelcome = require('./lib/netatmoWelcome');
const NetatmoSmokedetector = require('./lib/netatmoSmokedetector');
const NetatmoCOSensor = require('./lib/netatmoCOSensor');
const NetatmoDoorBell = require('./lib/netatmoDoorBell');
const NetatmoBubendorff = require('./lib/netatmoBubendorff');
const PictureStore = require('./lib/pictureStore');

/** Weather station and Home Coach send new values to Netatmo about every 10 minutes */
const DEFAULT_UPLOAD_PERIOD = 10 * 60;
/** Shorter distances between two uploads are not used as upload period (e.g. a restart of the station) */
const MIN_UPLOAD_PERIOD = 4 * 60;
/** Waiting time after the expected upload, so the new values are surely available at Netatmo */
const UPLOAD_MARGIN = 60;
const DEFAULT_CLIENT_ID = '574ddd152baa3cf9598b46cd';
const DEFAULT_CLIENT_SECRET = '6e3UcBKp005k9N0tpwp69fGYECqOpuhtEE9sWJW';

/**
 * Creates one adapter instance.
 *
 * @param {Partial<utils.AdapterOptions>} [options] adapter options
 * @returns {ioBroker.Adapter} adapter instance
 */
function startAdapter(options) {
    // All state of one adapter instance lives in this closure: in compact mode several instances share the module cache
    const netatmo = createNetatmoLib();
    let api = null;
    let budget = null;
    /** next polling per group */
    const pollTimers = {};
    /** elevation Netatmo reported for the station */
    let netatmoElevation = null;
    /** Text of the last logged polling plan */
    let lastPlanText = '';

    /** Last upload time (last_status_store, seconds) and learned upload period per poll group */
    const uploadTimes = {};
    /** Interval planned at the last update per poll group (ms) */
    const plannedIntervals = {};

    let coach = null;
    let station = null;
    let welcome = null;
    let smokedetector = null;
    let cosensor = null;
    let doorbell = null;
    let bubendorff = null;

    let storedOAuthData = {};
    let dataDir;
    let stopped = false;

    const extendedObjects = {};

    let adapter;

    function startInstance(options) {
        options = options || {};
        Object.assign(options, {
            name: adapterName, // adapter name
        });

        adapter = new utils.Adapter(options);
        adapter.on('message', obj => {
            if (!obj) {
                return true;
            }
            if (obj.command === 'send') {
                obj.command = obj.message;
                obj.message = null;
            }

            if (obj) {
                switch (obj.command) {
                    case 'setAway':
                        welcome &&
                            welcome.setAway(obj.message, (err, res) => {
                                obj.callback && adapter.sendTo(obj.from, obj.command, { err, res }, obj.callback);
                            });
                        break;
                    case 'setHome':
                        welcome &&
                            welcome.setHome(obj.message, (err, res) => {
                                obj.callback && adapter.sendTo(obj.from, obj.command, { err, res }, obj.callback);
                            });
                        break;
                    case 'deletePictures': {
                        const store = adapter.pictureStore || new PictureStore(adapter, 1);
                        store
                            .clear()
                            .then(
                                count =>
                                    obj.callback &&
                                    adapter.sendTo(
                                        obj.from,
                                        obj.command,
                                        { result: `${count} pictures deleted` },
                                        obj.callback,
                                    ),
                            )
                            .catch(
                                err =>
                                    obj.callback &&
                                    adapter.sendTo(obj.from, obj.command, { error: err.message }, obj.callback),
                            );
                        break;
                    }
                    case 'getRequestPlan':
                        getRequestPlan(obj.message).then(text => {
                            obj.callback && adapter.sendTo(obj.from, obj.command, { text }, obj.callback);
                        });
                        break;
                    case 'getElevation':
                        getSystemLanguage().then(lang => {
                            const de = lang === 'de';
                            const text = netatmoElevation
                                ? `${netatmoElevation.value} m${netatmoElevation.name ? ` – ${netatmoElevation.name}` : ''}`
                                : de
                                  ? 'noch nicht bekannt'
                                  : 'not known yet';
                            obj.callback && adapter.sendTo(obj.from, obj.command, { text }, obj.callback);
                        });
                        break;
                    case 'getOAuthStartLink': {
                        const args = obj.message;
                        adapter.log.debug(`Received OAuth start message: ${JSON.stringify(args)}`);
                        args.scope = getScopeList(args.scopes, !!(args.client_id && args.client_secret));
                        if (!args.client_id || !args.client_secret) {
                            if (args.client_id || args.client_secret) {
                                adapter.log.warn(
                                    `Only one of client_id or client_secret was set, using default values!`,
                                );
                            }
                            args.client_id = DEFAULT_CLIENT_ID;
                            args.client_secret = DEFAULT_CLIENT_SECRET;
                        }
                        if (!args.redirect_uri_base.endsWith('/')) {
                            args.redirect_uri_base += '/';
                        }
                        args.redirect_uri = `${args.redirect_uri_base}oauth2_callbacks/${adapter.namespace}/`;
                        delete args.redirect_uri_base;
                        adapter.log.debug(`Get OAuth start link data: ${JSON.stringify(args)}`);
                        const redirectData = api.getOAuth2AuthenticateStartLink(args);
                        storedOAuthData[redirectData.state] = args;

                        adapter.log.debug(`Get OAuth start link: ${redirectData.url}`);
                        obj.callback &&
                            adapter.sendTo(obj.from, obj.command, { openUrl: redirectData.url }, obj.callback);
                        break;
                    }
                    case 'oauth2Callback': {
                        const args = obj.message;
                        adapter.log.debug(`OAuthRedirectReceived: ${JSON.stringify(args)}`);

                        if (!args.state || !args.code) {
                            adapter.log.warn(`Error on OAuth callback: ${JSON.stringify(args)}`);
                            if (args.error) {
                                obj.callback &&
                                    adapter.sendTo(
                                        obj.from,
                                        obj.command,
                                        { error: `Netatmo error: ${args.error}. Please try again.` },
                                        obj.callback,
                                    );
                            } else {
                                obj.callback &&
                                    adapter.sendTo(
                                        obj.from,
                                        obj.command,
                                        {
                                            error: `Netatmo invalid response: ${JSON.stringify(args)}. Please try again.`,
                                        },
                                        obj.callback,
                                    );
                            }
                            return;
                        }

                        if (!storedOAuthData[args.state]) {
                            adapter.log.warn(
                                'OAuth callback with unknown state, please start the authentication again',
                            );
                            obj.callback &&
                                adapter.sendTo(
                                    obj.from,
                                    obj.command,
                                    { error: 'Unknown or expired OAuth state. Please try again.' },
                                    obj.callback,
                                );
                            return;
                        }

                        api.authenticate(args, async err => {
                            if (!err) {
                                const storedArgs = storedOAuthData[args.state];
                                delete storedOAuthData[args.state];
                                const native = storedArgs.scopes;
                                if (api.client_id !== DEFAULT_CLIENT_ID) {
                                    native.id = api.client_id;
                                    // encryptedNative: js-controller only decrypts, the adapter must store encrypted
                                    native.secret = adapter.encrypt(api.client_secret);
                                }

                                const tokenData = {
                                    access_token: api.access_token,
                                    refresh_token: api.refresh_token,
                                    scope: api.scope,
                                    client_id: api.client_id,
                                };
                                try {
                                    adapter.log.info(`Save OAuth data (scope: ${tokenData.scope})`);
                                    fs.writeFileSync(`${dataDir}/tokens.json`, JSON.stringify(tokenData), 'utf8');
                                } catch (err) {
                                    adapter.log.error(`Cannot write token file: ${err}`);
                                }

                                obj.callback &&
                                    adapter.sendTo(
                                        obj.from,
                                        obj.command,
                                        { result: 'Tokens updated successfully.' },
                                        obj.callback,
                                    );

                                adapter.log.info('Update data in adapter configuration ... restarting ...');
                                adapter.extendForeignObject(`system.adapter.${adapter.namespace}`, {
                                    native,
                                });
                            } else {
                                adapter.log.error(`OAuthRedirectReceived: ${err}`);
                                obj.callback &&
                                    adapter.sendTo(
                                        obj.from,
                                        obj.command,
                                        { error: `Error getting new tokens from Netatmo: ${err}. Please try again.` },
                                        obj.callback,
                                    );
                            }
                        });

                        break;
                    }
                    default:
                        adapter.log.warn(`Unknown command: ${obj.command}`);
                        break;
                }
            }

            return true;
        });

        adapter.on('unload', callback => {
            try {
                stopped = true;
                cleanupResources();
                api && api.stop();
                budget && void budget.stop();
                adapter.setState('info.connection', { val: false, ack: true });
                adapter.log.info('cleaned everything up...');
                callback();
            } catch {
                callback();
            }
        });

        adapter.on('stateChange', (id, state) => {
            adapter.log.debug(`stateChange ${id} ${JSON.stringify(state)}`);
            if (state && !state.ack) {
                if (id.startsWith(adapter.namespace)) {
                    id = id.substring(adapter.namespace.length + 1);
                }
                if (extendedObjects[id] && extendedObjects[id].native && extendedObjects[id].native.homeId) {
                    const obj = extendedObjects[id];
                    adapter.log.debug(`set state for field ${obj.native.field}`);
                    let value = obj.native.setValue !== undefined ? obj.native.setValue : state.val;
                    // Round shutter positions to the step reported by Netatmo. Only for 0..100, the special values
                    // -1 (stop) and -2 (jalousie) stay unchanged (#281).
                    const step = Number(obj.native.positionStep);
                    if (step > 1 && typeof value === 'number' && value >= 0) {
                        value = Math.min(100, Math.round(value / step) * step);
                    }
                    api.setState(
                        obj.native.homeId,
                        obj.native.moduleId,
                        obj.native.field,
                        value,
                        obj.native.bridgeId,
                        err => {
                            if (err) {
                                adapter.log.error(`Cannot set state ${id}: ${err}`);
                            } else {
                                adapter.log.debug(`State ${id} set successfully`);
                                // update data if set was successful
                                welcome && welcome.situativeUpdate(obj.native.homeId, obj.native.moduleId);
                                bubendorff && bubendorff.situativeUpdate(obj.native.homeId, obj.native.moduleId);
                            }
                        },
                    );
                }
            }
        });

        adapter.on('ready', () => main().catch(err => adapter.log.error(`Cannot start: ${err.message}`)));

        // js-controller needs the instance to attach its exit handler (#313)
        return adapter;
    }

    function cleanupResources() {
        try {
            for (const group of Object.keys(pollTimers)) {
                pollTimers[group] && adapter.clearTimeout(pollTimers[group]);
                pollTimers[group] = null;
            }

            station && station.finalize();
            coach && coach.finalize();
            welcome && welcome.finalize();
            smokedetector && smokedetector.finalize();
            cosensor && cosensor.finalize();
            doorbell && doorbell.finalize();
            bubendorff && bubendorff.finalize();
        } catch {
            // ignore
        }
    }

    function getScopeList(scopes, individualCredentials) {
        let scope = '';

        if (scopes.netatmoCoach) {
            scope += ' read_homecoach';
        }

        if (scopes.netatmoWelcome) {
            scope += ' read_camera read_presence';

            if (individualCredentials) {
                scope += ' access_camera access_presence write_camera write_presence';
            } else {
                adapter.log.info(`Welcome & Presence support limited because no individual ID/Secret provided.`);
            }
        }

        if (scopes.netatmoSmokedetector) {
            if (individualCredentials) {
                scope += ' read_smokedetector';
            } else {
                adapter.log.warn(`Smoke detector only supported with individual ID/Secret. Disabling!`);
                scopes.netatmoSmokedetector = false;
            }
        }

        if (scopes.netatmoCOSensor) {
            if (individualCredentials) {
                scope += ' read_carbonmonoxidedetector';
            } else {
                adapter.log.warn(`CO sensor only supported with individual ID/Secret. Disabling!`);
                scopes.netatmoCOSensor = false;
            }
        }

        if (scopes.netatmoDoorBell) {
            if (individualCredentials) {
                scope += ' read_doorbell access_doorbell';
            } else {
                adapter.log.warn(`Doorbell only supported with individual ID/Secret. Disabling!`);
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
            adapter.log.info('No product was chosen, using Weather station as default!');
            scopes.netatmoWeather = true;
        }

        if (scopes.netatmoWeather) {
            scope += ' read_station';
        }

        scope = scope.trim();

        return scope;
    }

    function isEquivalent(a, b) {
        //adapter.log.debug('Compare ' + JSON.stringify(a) + ' with ' +  JSON.stringify(b));
        // Create arrays of property names
        if (a === null || a === undefined || b === null || b === undefined) {
            return a === b;
        }
        const aProps = Object.getOwnPropertyNames(a);
        const bProps = Object.getOwnPropertyNames(b);

        // If number of properties is different,
        // objects are not equivalent
        if (aProps.length !== bProps.length) {
            //console.log('num props different: ' + JSON.stringify(aProps) + ' / ' + JSON.stringify(bProps));
            return false;
        }

        for (let i = 0; i < aProps.length; i++) {
            const propName = aProps[i];

            if (typeof a[propName] !== typeof b[propName]) {
                //console.log('type props ' + propName + ' different');
                return false;
            }
            if (typeof a[propName] === 'object') {
                if (!isEquivalent(a[propName], b[propName])) {
                    return false;
                }
            } else {
                // If values of same property are not equal,
                // objects are not equivalent
                if (a[propName] !== b[propName]) {
                    //console.log('props ' + propName + ' different');
                    return false;
                }
            }
        }

        // If we made it this far, objects
        // are considered equivalent
        return true;
    }

    /**
     * Since 4.3.0 the client secret is stored encrypted (encryptedNative). Up to 4.2 it was stored as plain
     * text, and js-controller would now "decrypt" that plain text into garbage. Netatmo client secrets only
     * contain letters and digits, encrypted values never do (they contain "$/" and ":" or binary characters),
     * so a plain secret is recognized reliably and encrypted once. The legacy username/password of the
     * login switched off by Netatmo in 2022 are removed from the configuration at the same time.
     * Writing the instance object restarts the adapter.
     *
     * @returns {Promise<boolean>} true if the configuration was changed (the adapter restarts)
     */
    async function migrateCredentials() {
        const objId = `system.adapter.${adapter.namespace}`;
        const obj = await adapter.getForeignObjectAsync(objId);
        if (!obj || !obj.native) {
            return false;
        }
        const native = obj.native;
        let changed = false;
        if (typeof native.secret === 'string' && /^[A-Za-z0-9]+$/.test(native.secret)) {
            native.secret = adapter.encrypt(native.secret);
            changed = true;
            adapter.log.info('Client secret is stored encrypted from now on');
        }
        for (const key of ['username', 'password']) {
            if (key in native) {
                delete native[key];
                changed = true;
            }
        }
        if (changed) {
            await adapter.setForeignObjectAsync(objId, obj);
        }
        return changed;
    }

    async function main() {
        adapter.setState('info.connection', { val: false, ack: true });

        let scope = '';
        let id = DEFAULT_CLIENT_ID;
        let secret = DEFAULT_CLIENT_SECRET;
        let individualCredentials = false;
        let access_token;
        let refresh_token;

        adapter.extendOrSetObjectNotExistsAsync = async (id, obj, options) => {
            if (!extendedObjects[id]) {
                adapter.log.debug(`Initially Check/Extend object ${id} ...`);
                extendedObjects[id] = JSON.parse(JSON.stringify(obj));
                return adapter.extendObjectAsync(id, obj, options);
            }
            if (!isEquivalent(extendedObjects[id], obj)) {
                adapter.log.debug(
                    `Update object ${id} ...${JSON.stringify(extendedObjects[id])} => ${JSON.stringify(obj)}`,
                );
                extendedObjects[id] = JSON.parse(JSON.stringify(obj));
                return adapter.extendObjectAsync(id, obj, options);
            }
        };

        if (await migrateCredentials()) {
            return;
        }

        if (adapter.config.id && adapter.config.secret) {
            id = adapter.config.id;
            secret = adapter.config.secret;
            individualCredentials = true;
            adapter.log.debug(`Use individual ID/Secret`);
        }

        scope = getScopeList(adapter.config, individualCredentials);

        dataDir = utils.getAbsoluteInstanceDataDir(adapter);

        try {
            if (!fs.existsSync(dataDir)) {
                fs.mkdirSync(dataDir);
            }
            if (fs.existsSync(`${dataDir}/tokens.json`)) {
                const tokens = JSON.parse(fs.readFileSync(`${dataDir}/tokens.json`, 'utf8'));
                if (tokens.client_id !== id) {
                    adapter.log.info(
                        `Stored tokens belong to the different client ID ${tokens.client_id} and not to the configured ID ... deleting`,
                    );
                    fs.unlinkSync(`${dataDir}/tokens.json`);
                } else {
                    access_token = tokens.access_token;
                    refresh_token = tokens.refresh_token;
                    adapter.log.info(`Using stored tokens to initialize (scope: ${tokens.scope})`);
                }
                if (tokens.scope !== scope) {
                    adapter.log.info(
                        `Stored tokens have different scope ${tokens.scope} and not the configured scope ${scope} ... If you miss data please authenticate again!`,
                    );
                }
            }
        } catch (err) {
            adapter.log.error(`Error reading stored tokens: ${err.message}`);
        }

        adapter.config.cleanup_interval = parseInt(adapter.config.cleanup_interval, 10);

        // The update interval is no longer configured, it is planned from the request budget
        // (lib/requestBudget.js, Netatmo limit of 100 requests per user and hour from March 2027).
        const minCleanupInterval = individualCredentials ? 5 : 20;
        if (isNaN(adapter.config.cleanup_interval) || adapter.config.cleanup_interval < minCleanupInterval) {
            adapter.log.warn(`Invalid cleanup interval "${adapter.config.cleanup_interval}", fallback to 60 minutes`);
            adapter.config.cleanup_interval = 60;
        }

        adapter.config.unknown_person_time = adapter.config.unknown_person_time || 24;

        adapter.config.location_elevation = Number(adapter.config.location_elevation) || 0;
        if (
            adapter.config.location_elevation_manual === undefined ||
            adapter.config.location_elevation_manual === null
        ) {
            // Up to 4.0.0 there was only the field "elevation" (default 0). An entered value stays manual,
            // 0 means: take the elevation from Netatmo. Saved once in the configuration (restarts the
            // instance once), so the checkbox on the configuration page matches.
            // Deliberately no default in io-package.json: js-controller adds new native defaults on update,
            // then old and new configurations could not be told apart.
            const manual = adapter.config.location_elevation !== 0;
            adapter.log.info(
                `Elevation is ${manual ? `kept as entered (${adapter.config.location_elevation} m)` : 'taken from Netatmo'} from now on`,
            );
            await adapter.extendForeignObjectAsync(`system.adapter.${adapter.namespace}`, {
                native: { location_elevation_manual: manual },
            });
            return;
        }

        /**
         * Elevation for the dew point: entered value or the one Netatmo reports for the station.
         *
         * @param {{altitude?: number}|undefined} place place of the station from Netatmo
         * @param {string} [name] name of the station
         * @returns {number} elevation in meters
         */
        adapter.reportUploadTime = reportUploadTime;

        adapter.getElevation = (place, name) => {
            if (place && typeof place.altitude === 'number') {
                netatmoElevation = { value: place.altitude, name: name || '' };
            }
            if (adapter.config.location_elevation_manual || !place || typeof place.altitude !== 'number') {
                return adapter.config.location_elevation;
            }
            return place.altitude;
        };

        const auth = {
            client_id: id,
            client_secret: secret,
            scope: scope,
        };
        if (refresh_token) {
            auth.access_token = access_token;
            auth.refresh_token = refresh_token;
        }

        budget = new RequestBudget(adapter, { shared: !individualCredentials });
        await budget.init();

        api = new netatmo();
        api.setAdapter(adapter);
        api.setBudget(budget);

        api.on('error', err => {
            adapter.log.warn(`API Error: ${err.message}`);
        });
        api.on('warning', err => {
            adapter.log.info(`API Warning: ${err.message}`);
        });
        api.on('access_token', () => {
            adapter.log.debug('Access token updated');
        });
        api.on('refresh_token', () => {
            adapter.log.debug('Refresh token updated, saving tokens');
            const tokenData = {
                access_token: api.access_token,
                refresh_token: api.refresh_token,
                scope: api.scope,
                client_id: api.client_id,
            };
            try {
                fs.writeFileSync(`${dataDir}/tokens.json`, JSON.stringify(tokenData), 'utf8');
            } catch (err) {
                adapter.log.error(`Cannot write token file: ${err}`);
            }
        });
        api.on('authenticated', () => {
            if (stopped) {
                return;
            }
            adapter.log.info(
                `Successfully authenticated with Netatmo ${api.client_id === DEFAULT_CLIENT_ID ? 'with general ioBroker client' : `with individual client-ID ${api.client_id}`}`,
            );

            cleanupResources();
            initialize();
            adapter.subscribeStates('*');
        });

        adapter.log.info(
            `Authenticating with Netatmo ${auth.client_id === DEFAULT_CLIENT_ID ? 'using general ioBroker client' : `using individual client-ID ${auth.client_id}`}`,
        );
        try {
            api.authenticate(auth);
        } catch (err) {
            adapter.log.error(`Error while authenticating: ${err.message}`);
        }
    }

    function initialize() {
        if (adapter.config.netatmoCoach) {
            coach = new NetatmoCoach(api, adapter);
        }
        if (adapter.config.netatmoWeather) {
            station = new NetatmoStation(api, adapter);
        }
        // picture links of Netatmo expire after a few hours, the store keeps the pictures (#312)
        const picturesKeep = adapter.config.picturesKeep;
        adapter.pictureStore = new PictureStore(
            adapter,
            picturesKeep === undefined || picturesKeep === null || picturesKeep === '' ? 1 : picturesKeep,
        );
        if (adapter.config.netatmoWelcome) {
            welcome = new NetatmoWelcome(api, adapter);
            welcome.init();
        }
        if (adapter.config.netatmoSmokedetector) {
            smokedetector = new NetatmoSmokedetector(api, adapter);
            smokedetector.init();
        }
        if (adapter.config.netatmoCOSensor) {
            cosensor = new NetatmoCOSensor(api, adapter);
            cosensor.init();
        }
        if (adapter.config.netatmoDoorBell) {
            doorbell = new NetatmoDoorBell(api, adapter);
            doorbell.init();
        }
        if (adapter.config.netatmoBubendorff) {
            bubendorff = new NetatmoBubendorff(api, adapter);
            bubendorff.init();
        }

        for (const group of activeGroups(adapter.config)) {
            pollGroup(group);
        }
    }

    /**
     * Polling groups of the selected device types.
     *
     * @param {Record<string, any>} config instance configuration (or the values from the configuration page)
     * @returns {string[]} groups: 'weather', 'coach', 'home'
     */
    function activeGroups(config) {
        const groups = [];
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

    /**
     * Polls one group and plans its next polling from the request budget.
     * Instead of fixed intervals the next update is planned after each update: from March 2027
     * Netatmo allows only 100 requests per user and hour, and switching and restarts use them too.
     * The products of the group "home" are updated at the same time, netatmoLib combines them into
     * one update (homedataExtended).
     *
     * @param {string} group 'weather', 'coach' or 'home'
     */
    function pollGroup(group) {
        pollTimers[group] = null;
        if (stopped || !budget) {
            return;
        }
        const budgetDelay = budget.waitTime();
        if (budgetDelay > 0) {
            adapter.log.debug(`Request budget used up, next ${group} update in ${Math.round(budgetDelay / 1000)} s`);
            pollTimers[group] = adapter.setTimeout(() => pollGroup(group), budgetDelay);
            return;
        }

        budget.recordCycle(group);
        api.poll(group, () => {
            if (group === 'weather') {
                station && station.requestUpdateWeatherStation();
            } else if (group === 'coach') {
                coach && coach.requestUpdateCoachStation();
            } else {
                welcome && welcome.requestUpdateIndoorCamera();
                smokedetector && smokedetector.requestUpdateSmokedetector();
                cosensor && cosensor.requestUpdateCOSensor();
                doorbell && doorbell.requestUpdateDoorBell();
                bubendorff && bubendorff.requestUpdateBubendorff();
            }
        });

        const plan = budget.plan(activeGroups(adapter.config));
        void budget.publish(plan);
        const text = RequestBudget.describe(plan.intervals, 'en');
        if (text !== lastPlanText) {
            const message = `Netatmo requests in the last hour: ${plan.used} (at most ${plan.cap}). Polling: ${text}`;
            lastPlanText ? adapter.log.debug(message) : adapter.log.info(message);
            lastPlanText = text;
        }
        const interval = plan.intervals[group] * 60 * 1000;
        plannedIntervals[group] = interval;
        pollTimers[group] = adapter.setTimeout(() => pollGroup(group), alignedDelay(group, interval));
    }

    /**
     * Remembers when a weather station or Home Coach last sent its values to Netatmo, so the next update
     * can be timed right after the next upload. The upload period is learned from the data.
     *
     * @param {string} group poll group (weather or coach)
     * @param {number} storeTime last_status_store of the device in seconds
     */
    function reportUploadTime(group, storeTime) {
        if (!storeTime) {
            return;
        }
        const entry = uploadTimes[group] || (uploadTimes[group] = { last: 0, period: 0 });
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
        if (pollTimers[group] && plannedIntervals[group] && !stopped) {
            adapter.clearTimeout(pollTimers[group]);
            pollTimers[group] = adapter.setTimeout(
                () => pollGroup(group),
                alignedDelay(group, plannedIntervals[group]),
            );
        }
    }

    /**
     * Delay until the next update of a group. For weather station and Home Coach the update is placed
     * shortly after the next expected upload of the device: polling at a fixed rhythm could fetch the
     * values up to 10 minutes late, with the same number of requests.
     *
     * @param {string} group poll group
     * @param {number} interval planned interval in ms
     * @returns {number} delay in ms
     */
    function alignedDelay(group, interval) {
        const entry = uploadTimes[group];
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
     * @returns {Promise<string>} language of the ioBroker system, default 'en'
     */
    async function getSystemLanguage() {
        try {
            const sys = await adapter.getForeignObjectAsync('system.config');
            return (sys && sys.common && sys.common.language) || 'en';
        } catch {
            return 'en';
        }
    }

    /**
     * Text for the configuration page: requests of the last hour and the planned intervals.
     *
     * @param {Record<string, any>} config values from the configuration page (device types, id, secret)
     * @returns {Promise<string>} text
     */
    async function getRequestPlan(config) {
        const lang = await getSystemLanguage();
        const de = lang === 'de';
        if (!budget) {
            return de ? 'Noch keine Daten, die Instanz startet gerade.' : 'No data yet, the instance is starting.';
        }
        config = config || {};
        const shared = !(config.id && config.secret);
        const plan = budget.plan(activeGroups(config), undefined, shared);
        const c = budget.counts();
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

    return startInstance(options);
}

// If started as allInOne mode => return function to create instance
if (require.main === module) {
    startAdapter();
} else {
    // compact mode
    module.exports = startAdapter;
}
