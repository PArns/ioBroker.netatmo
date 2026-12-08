module.exports = function (myapi, myadapter) {
    const deviceStatus = require('./deviceStatus.js');
    const api = myapi;
    const adapter = myadapter;

    const eventCleanUpTimer = {};

    // Netatmo does not reliably send "accepted_call" (nothing arrived when answering in the app).
    // So "ring" does not stay true, it is reset after RING_RESET_MS; accepted_call/missed_call
    // reset it immediately.
    const RING_RESET_MS = 60 * 1000;
    const ringResetTimer = {};

    // Netatmo delivers the messages of one ring (same session_id) in changing order and partly
    // minutes late, e.g. answered: incoming_call at once; not answered: rtc offer, missed_call,
    // incoming_call (2.5 min later) or missed_call, rtc offer, incoming_call. The live view in the app
    // sends no rtc push. So the FIRST message of a session (rtc offer, incoming_call, missed_call,
    // accepted_call) sets ring once, later messages of the same session do not; missed/accepted
    // end a running ring.
    /** Call sessions, key: session_id, value: {ended: boolean, ts: number} */
    const callSessions = new Map();
    const CALL_SESSION_KEEP_MS = 30 * 60 * 1000;
    const ringInitialized = new Set();

    let homeIds = [];
    let moduleIds = [];

    let finalized = false;

    let that = null;

    const EventEmitterBridge = require('./eventEmitterBridge.js');
    let eeB = null;

    // accepted_call resets "ring" when the call was answered in the app
    const DoorbellEvents = ['incoming_call', 'accepted_call', 'missed_call'];

    const SDSubtypes = {
        1: 'Missing SD Card',
        2: 'SD Card inserted',
        3: 'SD Card formated',
        4: 'Working SD Card',
        5: 'Defective SD Card',
        6: 'Incompatible SD Card speed',
        7: 'Insufficient SD Card space',
    };

    const AlimentationSubtypes = {
        1: 'incorrect power adapter',
        2: 'correct power adapter',
    };

    this.init = function () {
        // the callbacks of the API and timers need the instance, which is only known here
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        that = this;

        eeB = new EventEmitterBridge(api, adapter);
        adapter.log.info(`Doorbell: Registering realtime events with iot instance`);
        eeB.on('alert', async data => await onSocketAlert(data));
    };

    /**
     * Stores the picture of an event in the background (#312); the event handling does not wait for the download.
     *
     * @param {string} devicePath object path of the device, ending with a dot
     * @param {string} kind event type
     * @param {string | null | undefined} url picture link sent by Netatmo
     */
    function savePicture(devicePath, kind, url) {
        if (adapter.pictureStore && url) {
            adapter.pictureStore.save(devicePath.replace(/\.$/, ''), kind, url);
        }
    }

    this.finalize = function () {
        finalized = true;
        if (eeB) {
            adapter.log.info('Doorbell: Unregistering realtime events');
            eeB.destructor();
            eeB = null;
        }
        Object.keys(eventCleanUpTimer).forEach(id => adapter.clearInterval(eventCleanUpTimer[id]));
        Object.keys(ringResetTimer).forEach(id => adapter.clearTimeout(ringResetTimer[id]));
    };

    this.situativeUpdate = function (homeId, moduleId) {
        if (homeIds.includes(homeId) && moduleIds.includes(moduleId)) {
            that.requestUpdateDoorBell();
        }
    };

    this.requestUpdateDoorBell = function () {
        return new Promise(resolve => {
            api.homedataExtended(
                {
                    gateway_types: 'NDB',
                },
                async (err, data) => {
                    if (finalized) {
                        return;
                    }
                    api.reportResult('Doorbell', err);
                    if (err !== null) {
                        // already logged by reportResult
                    } else {
                        const homes = data.homes;
                        homeIds = [];
                        moduleIds = [];

                        if (Array.isArray(homes)) {
                            for (let h = 0; h < homes.length; h++) {
                                const aHome = homes[h];
                                if (!aHome.modules) {
                                    continue;
                                }

                                adapter.log.debug(`Initialize DoorBell for Home ${h}: ${JSON.stringify(aHome)}`);

                                await handleHome(aHome);

                                //const homeId = aHome.id.replace(/:/g, '-'); // formatName(aHome.name);
                                //eventCleanUpTimer[homeId] = eventCleanUpTimer[homeId] || adapter.setInterval(() =>
                                //    cleanUpEvents(homeId), cleanUpInterval * 60 * 1000);
                            }
                        }
                    }
                    resolve();
                },
            );
        });
    };

    /**
     * Remembers the state of a call session and removes old sessions.
     *
     * @param {string|undefined} sessionId session_id of the call
     * @param {boolean} ended true if the call was accepted or missed
     * @returns {{ended: boolean, ts: number}|undefined} previous state of the session
     */
    function updateCallSession(sessionId, ended) {
        if (!sessionId) {
            return undefined;
        }
        const now = Date.now();
        for (const [id, session] of callSessions) {
            if (now - session.ts > CALL_SESSION_KEEP_MS) {
                callSessions.delete(id);
            }
        }
        const previous = callSessions.get(sessionId);
        callSessions.set(sessionId, { ended: ended || !!(previous && previous.ended), ts: now });
        return previous;
    }

    /**
     * Sets "ring" and resets it after RING_RESET_MS.
     *
     * @param {string} ringId state ID of ring
     * @param {boolean} active true while it rings
     */
    async function setRing(ringId, active) {
        adapter.clearTimeout(ringResetTimer[ringId]);
        delete ringResetTimer[ringId];
        await adapter.setStateAsync(ringId, {
            val: active,
            ack: true,
        });
        if (active) {
            ringResetTimer[ringId] = adapter.setTimeout(() => {
                delete ringResetTimer[ringId];
                if (!finalized) {
                    adapter.setState(ringId, { val: false, ack: true });
                }
            }, RING_RESET_MS);
        }
    }

    async function onSocketAlert(data) {
        // start of the video call = somebody rang (comes immediately, incoming_call often minutes later)
        if (
            data &&
            data.push_type === 'NDB-rtc' &&
            data.data &&
            data.data.type === 'offer' &&
            data.home_id &&
            data.device_id &&
            moduleIds.includes(data.device_id)
        ) {
            adapter.log.debug(`new call (doorbell) ${JSON.stringify(data)}`);
            const previous = updateCallSession(data.session_id, false);
            if (data.session_id && !previous) {
                await setRing(`${data.home_id.replace(/:/g, '-')}.${data.device_id.replace(/:/g, '-')}.ring`, true);
            }
            return;
        }
        if (!data || (data.device_id && !moduleIds.includes(data.device_id)) || data.event_type === undefined) {
            adapter.log.debug(`new alarm (doorbell) IGNORE ${JSON.stringify(data)}`);
            return;
        }
        adapter.log.debug(`new alarm (doorbell) ${JSON.stringify(data)}`);

        const now = new Date().toString();

        if (data) {
            const path = `${data.home_id.replace(/:/g, '-')}.LastEventData.`; // formatName(data.home_name) + '.LastEventData.';
            const devicePath = `${data.home_id.replace(/:/g, '-')}.${data.device_id.replace(/:/g, '-')}.`;
            const deviceEventPath = `${path}${data.device_id.replace(/:/g, '-')}.`;
            let handledEvent = true;
            if (DoorbellEvents.includes(data.event_type)) {
                const incoming = data.event_type === 'incoming_call';
                const ringId = `${devicePath}ring`;
                if (!data.session_id) {
                    // without session: incoming_call rings, accepted/missed end it
                    await setRing(ringId, incoming);
                } else {
                    const previous = updateCallSession(data.session_id, !incoming);
                    if (!previous) {
                        // first event of this call (also a missed_call that arrives first): ring once
                        await setRing(ringId, true);
                    } else if (!incoming && !previous.ended) {
                        await setRing(ringId, false);
                    } else {
                        adapter.log.debug(
                            `${data.event_type} of known call session ${data.session_id} (${previous.ended ? 'already ended' : 'ringing'}), ring not changed`,
                        );
                    }
                }
                await adapter.setStateAsync(`${devicePath}${data.event_type}.snapshot_url`, {
                    val: data.snapshot_url || null,
                    ack: true,
                });
                savePicture(devicePath, data.event_type, data.snapshot_url || data.vignette_url);
                await adapter.setStateAsync(`${devicePath}${data.event_type}.LastEvent`, {
                    val: now,
                    ack: true,
                });
                await adapter.setStateAsync(`${devicePath}${data.event_type}.LastEventId`, {
                    val: data.event_id,
                    ack: true,
                });

                await adapter.setStateAsync(`${deviceEventPath}event`, { val: true, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}time`, { val: now, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: data.camera_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}type`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}typename`, { val: data.event_type, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}message`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_key`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_url`, { val: data.snapshot_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_key`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_url`, { val: data.vignette_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}event_id`, { val: data.event_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: data.subevent_id, ack: true });
            } else if (data.event_type === 'human') {
                //add events for Doorbell
                //type: 1 human; 2 animal; 3 vehicle
                await adapter.setStateAsync(`${deviceEventPath}event`, { val: true, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}time`, { val: now, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: data.camera_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}type`, { val: 1, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}typename`, { val: data.event_type, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}message`, { val: data.message, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: data.snapshot_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_key`, { val: data.snapshot_key, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_url`, { val: data.snapshot_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: data.vignette_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_key`, { val: data.vignette_key, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_url`, { val: data.vignette_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}event_id`, { val: data.event_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: data.subevent_id, ack: true });
                savePicture(devicePath, data.event_type, data.snapshot_url || data.vignette_url);
            } else if (data.event_type === 'animal') {
                await adapter.setStateAsync(`${deviceEventPath}event`, { val: true, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}time`, { val: now, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: data.camera_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}type`, { val: 2, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}typename`, { val: data.event_type, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}message`, { val: data.message, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: data.snapshot_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_key`, { val: data.snapshot_key, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_url`, { val: data.snapshot_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: data.vignette_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_key`, { val: data.vignette_key, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_url`, { val: data.vignette_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}event_id`, { val: data.event_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: data.subevent_id, ack: true });
                savePicture(devicePath, data.event_type, data.snapshot_url || data.vignette_url);
            } else if (data.event_type === 'vehicle') {
                await adapter.setStateAsync(`${deviceEventPath}event`, { val: true, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}time`, { val: now, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: data.camera_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}type`, { val: 3, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}typename`, { val: data.event_type, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}message`, { val: data.message, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: data.snapshot_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_key`, { val: data.snapshot_key, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_url`, { val: data.snapshot_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: data.vignette_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_key`, { val: data.vignette_key, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_url`, { val: data.vignette_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}event_id`, { val: data.event_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: data.subevent_id, ack: true });
                savePicture(devicePath, data.event_type, data.snapshot_url || data.vignette_url);
            } else if (data.snapshot_id || data.vignette_id) {
                await adapter.setStateAsync(`${deviceEventPath}event`, { val: false, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}time`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}type`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}typename`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}message`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: data.snapshot_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_key`, { val: data.snapshot_key, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}snapshot_url`, { val: data.snapshot_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: data.vignette_id, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_key`, { val: data.vignette_key, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}vignette_url`, { val: data.vignette_url, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}event_id`, { val: null, ack: true });
                await adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: null, ack: true });
            } else {
                handledEvent = false;
                if (data.event_type === 'connection' || data.event_type === 'disconnection') {
                    // Set reachability directly from the webhook. No immediate update, because homestatus often
                    // reports the new state with a delay (would flap offline/online); the next regular update
                    // confirms the value.
                    const nameState = await adapter.getStateAsync(`${devicePath}info.name`);
                    const label = (nameState && nameState.val) || data.device_id;
                    await deviceStatus.setReachable(
                        adapter,
                        `${devicePath}info.reachable`,
                        data.device_id,
                        String(label),
                        data.event_type === 'connection',
                    );
                } else {
                    await that.requestUpdateDoorBell();
                }
            }
            if (handledEvent) {
                await adapter.setStateAsync(`${path}LastPushType`, { val: data.push_type, ack: true });
                await adapter.setStateAsync(`${path}LastEventType`, { val: data.event_type, ack: true });
                await adapter.setStateAsync(`${path}LastEventDeviceId`, { val: data.device_id, ack: true });
                await adapter.setStateAsync(`${path}LastEventId`, { val: data.event_id, ack: true });
                await adapter.setStateAsync(`${path}LastEvent`, { val: now, ack: true });
            }
        }
    }

    /*
    function formatName(aHomeName) {
        return aHomeName.replace(/ /g, '-').replace(/---/g, '-').replace(/--/g, '-').replace(adapter.FORBIDDEN_CHARS, '_').replace(/\s|\./g, '_');
    }
    */

    // Initialize DoorBell for Home 0:
    // {"id":"5826e917743c36ee998c547c","name":"HomeKit","altitude":122,"coordinates":[12.381157535045338,51.385008535665726],"country":"DE","timezone":"Europe/Berlin","rooms":[{"id":"1023855399","name":"Wohnzimmer","type":"livingroom"},{"id":"2459706030","name":"Schlafzimmer","type":"bedroom"},{"id":"4140847963","name":"Garten","type":"outdoor"},{"id":"4224394592","name":"Haustür","type":"custom","module_ids":["70:ee:50:73:68:b2"]}],"modules":[{"id":"70:ee:50:73:68:b2","type":"NDB","name":"Netatmo Türklingel","setup_date":1608902813,"room_id":"4224394592"}]}
    async function handleHome(aHome) {
        const homeId = aHome.id.replace(/:/g, '-'); //formatName(aHome.name);

        homeIds.push(aHome.id);

        // Join HomeID
        if (eeB) {
            eeB.joinHome(aHome.id);
        }

        await adapter.extendOrSetObjectNotExistsAsync(homeId, {
            type: 'folder',
            common: {
                name: aHome.name || aHome.id,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData`, {
            type: 'channel',
            common: {
                name: 'LastEventData',
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastPushType`, {
            type: 'state',
            common: {
                name: 'LastPushType',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastEventId`, {
            type: 'state',
            common: {
                name: 'LastEventId',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastEventType`, {
            type: 'state',
            common: {
                name: 'LastEventTypes',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastEventDeviceId`, {
            type: 'state',
            common: {
                name: 'LastEventDeviceId',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastEvent`, {
            type: 'state',
            common: {
                name: 'LastEvent',
                type: 'string',
                role: 'date',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        // adapter.log.debug(JSON.stringify(aHome))

        if (aHome.modules) {
            for (const aDoorBell of aHome.modules) {
                if (aDoorBell.id) {
                    moduleIds.push(aDoorBell.id);
                    await handleDoorbell(aDoorBell, aHome);
                }
            }
        }
    }

    async function handleDoorbell(aDoorbell, aHome) {
        const aParent = aHome.id.replace(/:/g, '-'); // formatName(aHome.name);
        const aParentRooms = aHome.rooms;
        const fullPath = `${aParent}.${aDoorbell.id.replace(/:/g, '-')}`;
        const infoPath = `${fullPath}.info`;

        await adapter.extendOrSetObjectNotExistsAsync(fullPath, {
            type: 'device',
            common: {
                name: aDoorbell.name || aDoorbell.id,
            },
            native: {
                id: aDoorbell.id,
                type: aDoorbell.type,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(infoPath, {
            type: 'channel',
            common: {
                name: `${aDoorbell.name || aDoorbell.id} Info`,
            },
            native: {},
        });

        await deviceStatus.updateDeviceStatus(adapter, infoPath, aDoorbell);

        if (aDoorbell.id) {
            await adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.id`, {
                type: 'state',
                common: {
                    name: 'Doorbell ID',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await adapter.setStateAsync(`${infoPath}.id`, { val: aDoorbell.id, ack: true });
        }

        if (aDoorbell.setup_date) {
            await adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.setup_date`, {
                type: 'state',
                common: {
                    name: 'Doorbell setup date',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await adapter.setStateAsync(`${infoPath}.setup_date`, {
                val: new Date(aDoorbell.setup_date * 1000).toString(),
                ack: true,
            });
        }

        if (aDoorbell.name) {
            await adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.name`, {
                type: 'state',
                common: {
                    name: 'Doorbell name',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await adapter.setStateAsync(`${infoPath}.name`, { val: aDoorbell.name, ack: true });
        }

        if (aDoorbell.sd_status) {
            await adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.sd_status`, {
                type: 'state',
                common: {
                    name: 'SD card State (on/off)',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await adapter.setStateAsync(`${infoPath}.sd_status`, { val: SDSubtypes[aDoorbell.sd_status], ack: true });
        }

        if (aDoorbell.alim_status) {
            await adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.alim_status`, {
                type: 'state',
                common: {
                    name: 'Power Supply State (on/off)',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await adapter.setStateAsync(`${infoPath}.alim_status`, {
                val: AlimentationSubtypes[aDoorbell.alim_status],
                ack: true,
            });
        }

        if (aDoorbell.room_id) {
            const roomName = aParentRooms.find(r => r.id === aDoorbell.room_id);
            if (roomName) {
                await adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.room`, {
                    type: 'state',
                    common: {
                        name: 'Doorbell Room',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });

                await adapter.setStateAsync(`${infoPath}.room`, { val: roomName.name, ack: true });
            }
        }

        for (const e of DoorbellEvents) {
            await adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${e}`, {
                type: 'channel',
                common: {
                    name: e,
                },
            });

            await adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${e}.LastEventId`, {
                type: 'state',
                common: {
                    name: 'LastEventId',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
                native: {
                    id: aHome.id,
                    event: e,
                },
            });

            await adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${e}.LastEvent`, {
                type: 'state',
                common: {
                    name: 'LastEvent',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
                native: {
                    id: aHome.id,
                    event: e,
                },
            });

            await adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${e}.snapshot_url`, {
                type: 'state',
                common: {
                    name: 'snapshot_url',
                    type: 'string',
                    role: 'url.cam',
                    read: true,
                    write: false,
                },
                native: {
                    id: aHome.id,
                    event: e,
                },
            });
        }

        await adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.ring`, {
            type: 'state',
            common: {
                name: 'active',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        // "ring" kann nach einem Neustart noch auf true stehen (Reset-Timer ging verloren)
        if (!ringInitialized.has(fullPath)) {
            ringInitialized.add(fullPath);
            const ringState = await adapter.getStateAsync(`${fullPath}.ring`);
            if (ringState && ringState.val === true) {
                await adapter.setStateAsync(`${fullPath}.ring`, { val: false, ack: true });
            }
        }

        const deviceEventPath = `${aParent}.LastEventData.${aDoorbell.id.replace(/:/g, '-')}.`;

        // create sub-states for Doorbell
        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath.substring(0, deviceEventPath.length - 1)}`, {
            type: 'channel',
            common: {
                name: 'Events',
            },
            native: {},
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}event`, {
            type: 'state',
            common: {
                name: 'event',
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}time`, {
            type: 'state',
            common: {
                name: 'time',
                type: 'string',
                role: 'date',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}camera_id`, {
            type: 'state',
            common: {
                name: 'camera_id',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}type`, {
            type: 'state',
            common: {
                name: 'type',
                type: 'number',
                role: 'value',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}typename`, {
            type: 'state',
            common: {
                name: 'typename',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}message`, {
            type: 'state',
            common: {
                name: 'message',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}snapshot_id`, {
            type: 'state',
            common: {
                name: 'snapshot_id',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}snapshot_key`, {
            type: 'state',
            common: {
                name: 'snapshot_key',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}snapshot_url`, {
            type: 'state',
            common: {
                name: 'snapshot_url',
                type: 'string',
                role: 'url.cam',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}vignette_id`, {
            type: 'state',
            common: {
                name: 'vignette_id',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}vignette_key`, {
            type: 'state',
            common: {
                name: 'vignette_key',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}vignette_url`, {
            type: 'state',
            common: {
                name: 'vignette_url',
                type: 'string',
                role: 'url',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}event_id`, {
            type: 'state',
            common: {
                name: 'event_id',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}subevent_id`, {
            type: 'state',
            common: {
                name: 'subevent_id',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        // Initialize Doorbell Place
        if (aHome.place) {
            await handlePlace(aHome.place, fullPath);
        }
    }

    async function handlePlace(aPlace, aParent) {
        const fullPath = `${aParent}.place`;

        await adapter.extendOrSetObjectNotExistsAsync(fullPath, {
            type: 'channel',
            common: {
                name: 'place',
            },
        });

        if (aPlace.city) {
            await adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.city`, {
                type: 'state',
                common: {
                    name: 'city',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await adapter.setStateAsync(`${fullPath}.city`, { val: aPlace.city, ack: true });
        }

        if (aPlace.country) {
            await adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.country`, {
                type: 'state',
                common: {
                    name: 'country',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await adapter.setStateAsync(`${fullPath}.country`, { val: aPlace.country, ack: true });
        }

        if (aPlace.timezone) {
            await adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.timezone`, {
                type: 'state',
                common: {
                    name: 'timezone',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await adapter.setStateAsync(`${fullPath}.timezone`, { val: aPlace.timezone, ack: true });
        }
    }

    /*
    function cleanUpEvents(home) {
        adapter.getForeignObjects(`netatmo.${adapter.instance}.${home}.Events.*`, 'channel', (errEvents, objEvents) => {
            if (errEvents) {
                adapter.log.error(errEvents);
            } else if (objEvents) {
                const cleanupDate = new Date().getTime() - EventTime * 60 * 60 * 1000;

                for (const aEventId in objEvents) {
                    //adapter.getForeignObject(aEventId + '.time', 'state', function (errTime, objTime) {
                    adapter.getState(`${aEventId}.time`, async (errTime, stateTime) => {
                        if (errTime) {
                            adapter.log.error(errTime);
                        } else if (stateTime) {
                            let eventDate;

                            try {
                                eventDate = new Date(stateTime.val).getTime();
                            } catch (e) {
                                eventDate = null;
                            }

                            adapter.log.debug(`Cleanup CO Events: Check time for ${aEventId}: (${stateTime.val}) ${cleanupDate} > ${eventDate}`);
                            if ((cleanupDate > eventDate) || eventDate == null) {
                                adapter.log.info(`CO Event ${aEventId} expired, so cleanup`);
                                try {
                                    await adapter.delObjectAsync(aEventId, {recursive: true});
                                } catch (err) {
                                    adapter.log.warn(`Could not delete object ${aEventId} during cleanup. Please remove yourself.`);
                                }
                            }
                        }
                    });
                }
            }
        });
    }
    */
};
