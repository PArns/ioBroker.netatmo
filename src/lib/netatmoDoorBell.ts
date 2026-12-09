import type { NetatmoApi } from './netatmoLib';
import type { Home, HomeModule, HomesData, WebhookAlert } from './netatmoTypes';
import type { NetatmoAdapter } from './types';
import * as deviceStatus from './deviceStatus';
import { EventEmitterBridge } from './eventEmitterBridge';

// Netatmo does not reliably send "accepted_call" (nothing arrived when answering in the app).
// So "ring" does not stay true, it is reset after RING_RESET_MS; accepted_call/missed_call
// reset it immediately.
const RING_RESET_MS = 60 * 1000;

const CALL_SESSION_KEEP_MS = 30 * 60 * 1000;

// accepted_call resets "ring" when the call was answered in the app
const DoorbellEvents = ['incoming_call', 'accepted_call', 'missed_call'];

const SDSubtypes: Record<number, string> = {
    1: 'Missing SD Card',
    2: 'SD Card inserted',
    3: 'SD Card formated',
    4: 'Working SD Card',
    5: 'Defective SD Card',
    6: 'Incompatible SD Card speed',
    7: 'Insufficient SD Card space',
};

const AlimentationSubtypes: Record<number, string> = {
    1: 'incorrect power adapter',
    2: 'correct power adapter',
};

/** State of a call session */
interface CallSession {
    /** the call was accepted or missed */
    ended: boolean;
    /** last message (ms) */
    ts: number;
}

/** Doorbell: homes data with gateway type NDB, realtime events via iot instance */
export class NetatmoDoorBell {
    private readonly api: NetatmoApi;
    private readonly adapter: NetatmoAdapter;
    private readonly ringResetTimer: Record<string, ioBroker.Timeout | undefined> = {};
    // Netatmo delivers the messages of one ring (same session_id) in changing order and partly
    // minutes late, e.g. answered: incoming_call at once; not answered: rtc offer, missed_call,
    // incoming_call (2.5 min later) or missed_call, rtc offer, incoming_call. The live view in the app
    // sends no rtc push. So the FIRST message of a session (rtc offer, incoming_call, missed_call,
    // accepted_call) sets ring once, later messages of the same session do not; missed/accepted
    // end a running ring.
    /** Call sessions, key: session_id */
    private readonly callSessions = new Map<string, CallSession>();
    private readonly ringInitialized = new Set<string>();
    private homeIds: string[] = [];
    private moduleIds: string[] = [];
    private finalized = false;
    private eeB: EventEmitterBridge | null = null;

    /**
     * @param api Netatmo API of the instance
     * @param adapter adapter instance
     */
    constructor(api: NetatmoApi, adapter: NetatmoAdapter) {
        this.api = api;
        this.adapter = adapter;
    }

    /** Registers the realtime events */
    init(): void {
        this.eeB = EventEmitterBridge.get(this.api, this.adapter);
        this.adapter.log.info(`Doorbell: Registering realtime events with iot instance`);
        this.eeB.on('alert', (data: WebhookAlert) => void this.onSocketAlert(data));
    }

    /**
     * Stores the picture of an event in the background (#312); the event handling does not wait for the download.
     *
     * @param devicePath object path of the device, ending with a dot
     * @param kind event type
     * @param url picture link sent by Netatmo
     */
    private savePicture(devicePath: string, kind: string, url: string | null | undefined): void {
        if (this.adapter.pictureStore && url) {
            void this.adapter.pictureStore.save(devicePath.replace(/\.$/, ''), kind, url);
        }
    }

    /** Stops the module (adapter stop or new login) */
    finalize(): void {
        this.finalized = true;
        if (this.eeB) {
            this.adapter.log.info('Doorbell: Unregistering realtime events');
            this.eeB.destructor();
            this.eeB = null;
        }
        Object.values(this.ringResetTimer).forEach(timer => timer && this.adapter.clearTimeout(timer));
    }

    /**
     * Updates the data soon after a value of this module was switched.
     *
     * @param homeId home ID
     * @param moduleId module ID
     */
    situativeUpdate(homeId: string, moduleId?: string): void {
        if (moduleId && this.homeIds.includes(homeId) && this.moduleIds.includes(moduleId)) {
            void this.requestUpdateDoorBell();
        }
    }

    /** Reads the data of the homes and writes the states */
    async requestUpdateDoorBell(): Promise<void> {
        let data: HomesData;
        try {
            data = await this.api.homedataExtended(['NDB']);
        } catch (err) {
            !this.finalized && this.api.reportResult('Doorbell', err);
            return;
        }
        if (this.finalized) {
            return;
        }
        this.api.reportResult('Doorbell', null);
        try {
            const homes = data.homes;
            this.homeIds = [];
            this.moduleIds = [];

            if (Array.isArray(homes)) {
                for (let h = 0; h < homes.length; h++) {
                    const aHome = homes[h];
                    if (!aHome.modules) {
                        continue;
                    }

                    this.adapter.log.debug(`Initialize DoorBell for Home ${h}: ${JSON.stringify(aHome)}`);

                    await this.handleHome(aHome);
                }
            }
        } catch (err) {
            this.adapter.log.error(`Doorbell: ${err.message}`);
        }
    }

    /**
     * Remembers the state of a call session and removes old sessions.
     *
     * @param sessionId session_id of the call
     * @param ended true if the call was accepted or missed
     * @returns previous state of the session
     */
    private updateCallSession(sessionId: string | undefined, ended: boolean): CallSession | undefined {
        if (!sessionId) {
            return undefined;
        }
        const now = Date.now();
        for (const [id, session] of this.callSessions) {
            if (now - session.ts > CALL_SESSION_KEEP_MS) {
                this.callSessions.delete(id);
            }
        }
        const previous = this.callSessions.get(sessionId);
        this.callSessions.set(sessionId, { ended: ended || !!(previous && previous.ended), ts: now });
        return previous;
    }

    /**
     * Sets "ring" and resets it after RING_RESET_MS.
     *
     * @param ringId state ID of ring
     * @param active true while it rings
     */
    private async setRing(ringId: string, active: boolean): Promise<void> {
        this.ringResetTimer[ringId] && this.adapter.clearTimeout(this.ringResetTimer[ringId]);
        delete this.ringResetTimer[ringId];
        await this.adapter.setStateAsync(ringId, {
            val: active,
            ack: true,
        });
        if (active) {
            this.ringResetTimer[ringId] = this.adapter.setTimeout(() => {
                delete this.ringResetTimer[ringId];
                if (!this.finalized) {
                    void this.adapter.setState(ringId, { val: false, ack: true });
                }
            }, RING_RESET_MS);
        }
    }

    private async onSocketAlert(data: WebhookAlert): Promise<void> {
        // start of the video call = somebody rang (comes immediately, incoming_call often minutes later)
        if (
            data &&
            data.push_type === 'NDB-rtc' &&
            data.data &&
            data.data.type === 'offer' &&
            data.home_id &&
            data.device_id &&
            this.moduleIds.includes(data.device_id)
        ) {
            this.adapter.log.debug(`new call (doorbell) ${JSON.stringify(data)}`);
            const previous = this.updateCallSession(data.session_id, false);
            if (data.session_id && !previous) {
                await this.setRing(
                    `${data.home_id.replace(/:/g, '-')}.${data.device_id.replace(/:/g, '-')}.ring`,
                    true,
                );
            }
            return;
        }
        if (
            !data ||
            !data.home_id ||
            !data.device_id ||
            !this.moduleIds.includes(data.device_id) ||
            data.event_type === undefined
        ) {
            this.adapter.log.debug(`new alarm (doorbell) IGNORE ${JSON.stringify(data)}`);
            return;
        }
        this.adapter.log.debug(`new alarm (doorbell) ${JSON.stringify(data)}`);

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
                    await this.setRing(ringId, incoming);
                } else {
                    const previous = this.updateCallSession(data.session_id, !incoming);
                    if (!previous) {
                        // first event of this call (also a missed_call that arrives first): ring once
                        await this.setRing(ringId, true);
                    } else if (!incoming && !previous.ended) {
                        await this.setRing(ringId, false);
                    } else {
                        this.adapter.log.debug(
                            `${data.event_type} of known call session ${data.session_id} (${previous.ended ? 'already ended' : 'ringing'}), ring not changed`,
                        );
                    }
                }
                await this.adapter.setStateAsync(`${devicePath}${data.event_type}.snapshot_url`, {
                    val: data.snapshot_url || null,
                    ack: true,
                });
                this.savePicture(devicePath, data.event_type, data.snapshot_url || data.vignette_url);
                await this.adapter.setStateAsync(`${devicePath}${data.event_type}.LastEvent`, {
                    val: now,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${devicePath}${data.event_type}.LastEventId`, {
                    val: data.event_id,
                    ack: true,
                });

                await this.adapter.setStateAsync(`${deviceEventPath}event`, { val: true, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}time`, { val: now, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: data.camera_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}type`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}typename`, { val: data.event_type, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}message`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_key`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_url`, {
                    val: data.snapshot_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_key`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_url`, {
                    val: data.vignette_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}event_id`, { val: data.event_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: data.subevent_id, ack: true });
            } else if (data.event_type === 'human') {
                //add events for Doorbell
                //type: 1 human; 2 animal; 3 vehicle
                await this.adapter.setStateAsync(`${deviceEventPath}event`, { val: true, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}time`, { val: now, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: data.camera_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}type`, { val: 1, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}typename`, { val: data.event_type, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}message`, { val: data.message, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: data.snapshot_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_key`, {
                    val: data.snapshot_key,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_url`, {
                    val: data.snapshot_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: data.vignette_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_key`, {
                    val: data.vignette_key,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_url`, {
                    val: data.vignette_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}event_id`, { val: data.event_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: data.subevent_id, ack: true });
                this.savePicture(devicePath, data.event_type, data.snapshot_url || data.vignette_url);
            } else if (data.event_type === 'animal') {
                await this.adapter.setStateAsync(`${deviceEventPath}event`, { val: true, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}time`, { val: now, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: data.camera_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}type`, { val: 2, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}typename`, { val: data.event_type, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}message`, { val: data.message, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: data.snapshot_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_key`, {
                    val: data.snapshot_key,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_url`, {
                    val: data.snapshot_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: data.vignette_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_key`, {
                    val: data.vignette_key,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_url`, {
                    val: data.vignette_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}event_id`, { val: data.event_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: data.subevent_id, ack: true });
                this.savePicture(devicePath, data.event_type, data.snapshot_url || data.vignette_url);
            } else if (data.event_type === 'vehicle') {
                await this.adapter.setStateAsync(`${deviceEventPath}event`, { val: true, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}time`, { val: now, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: data.camera_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}type`, { val: 3, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}typename`, { val: data.event_type, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}message`, { val: data.message, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: data.snapshot_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_key`, {
                    val: data.snapshot_key,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_url`, {
                    val: data.snapshot_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: data.vignette_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_key`, {
                    val: data.vignette_key,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_url`, {
                    val: data.vignette_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}event_id`, { val: data.event_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: data.subevent_id, ack: true });
                this.savePicture(devicePath, data.event_type, data.snapshot_url || data.vignette_url);
            } else if (data.snapshot_id || data.vignette_id) {
                await this.adapter.setStateAsync(`${deviceEventPath}event`, { val: false, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}time`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}camera_id`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}type`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}typename`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}message`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_id`, { val: data.snapshot_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_key`, {
                    val: data.snapshot_key,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}snapshot_url`, {
                    val: data.snapshot_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_id`, { val: data.vignette_id, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_key`, {
                    val: data.vignette_key,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}vignette_url`, {
                    val: data.vignette_url,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${deviceEventPath}event_id`, { val: null, ack: true });
                await this.adapter.setStateAsync(`${deviceEventPath}subevent_id`, { val: null, ack: true });
            } else {
                handledEvent = false;
                if (data.event_type === 'connection' || data.event_type === 'disconnection') {
                    // Set reachability directly from the webhook. No immediate update, because homestatus often
                    // reports the new state with a delay (would flap offline/online); the next regular update
                    // confirms the value.
                    const nameState = await this.adapter.getStateAsync(`${devicePath}info.name`);
                    const label = (nameState && nameState.val) || data.device_id;
                    await deviceStatus.setReachable(
                        this.adapter,
                        `${devicePath}info.reachable`,
                        data.device_id,
                        String(label),
                        data.event_type === 'connection',
                    );
                } else {
                    await this.requestUpdateDoorBell();
                }
            }
            if (handledEvent) {
                await this.adapter.setStateAsync(`${path}LastPushType`, { val: data.push_type, ack: true });
                await this.adapter.setStateAsync(`${path}LastEventType`, { val: data.event_type, ack: true });
                await this.adapter.setStateAsync(`${path}LastEventDeviceId`, { val: data.device_id, ack: true });
                await this.adapter.setStateAsync(`${path}LastEventId`, { val: data.event_id, ack: true });
                await this.adapter.setStateAsync(`${path}LastEvent`, { val: now, ack: true });
            }
        }
    }

    // Initialize DoorBell for Home 0:
    // {"id":"5826e917743c36ee998c547c","name":"HomeKit","altitude":122,"coordinates":[12.381157535045338,51.385008535665726],"country":"DE","timezone":"Europe/Berlin","rooms":[{"id":"1023855399","name":"Wohnzimmer","type":"livingroom"},{"id":"2459706030","name":"Schlafzimmer","type":"bedroom"},{"id":"4140847963","name":"Garten","type":"outdoor"},{"id":"4224394592","name":"Haustür","type":"custom","module_ids":["70:ee:50:73:68:b2"]}],"modules":[{"id":"70:ee:50:73:68:b2","type":"NDB","name":"Netatmo Türklingel","setup_date":1608902813,"room_id":"4224394592"}]}
    private async handleHome(aHome: Home): Promise<void> {
        const homeId = aHome.id.replace(/:/g, '-'); //formatName(aHome.name);

        this.homeIds.push(aHome.id);

        // Join HomeID
        if (this.eeB) {
            this.eeB.joinHome(aHome.id);
        }

        await this.adapter.extendOrSetObjectNotExistsAsync(homeId, {
            type: 'folder',
            common: {
                name: aHome.name || aHome.id,
            },
            native: {
                id: aHome.id,
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData`, {
            type: 'channel',
            common: {
                name: 'LastEventData',
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastPushType`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastEventId`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastEventType`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastEventDeviceId`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastEvent`, {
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
                    this.moduleIds.push(aDoorBell.id);
                    await this.handleDoorbell(aDoorBell, aHome);
                }
            }
        }
    }

    private async handleDoorbell(aDoorbell: HomeModule, aHome: Home): Promise<void> {
        const aParent = aHome.id.replace(/:/g, '-'); // formatName(aHome.name);
        const aParentRooms = aHome.rooms || [];
        const fullPath = `${aParent}.${aDoorbell.id.replace(/:/g, '-')}`;
        const infoPath = `${fullPath}.info`;

        await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
            type: 'device',
            common: {
                name: aDoorbell.name || aDoorbell.id,
            },
            native: {
                id: aDoorbell.id,
                type: aDoorbell.type,
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(infoPath, {
            type: 'channel',
            common: {
                name: `${aDoorbell.name || aDoorbell.id} Info`,
            },
            native: {},
        });

        await deviceStatus.updateDeviceStatus(this.adapter, infoPath, aDoorbell);

        if (aDoorbell.id) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.id`, {
                type: 'state',
                common: {
                    name: 'Doorbell ID',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${infoPath}.id`, { val: aDoorbell.id, ack: true });
        }

        if (aDoorbell.setup_date) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.setup_date`, {
                type: 'state',
                common: {
                    name: 'Doorbell setup date',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.setup_date`, {
                val: new Date(aDoorbell.setup_date * 1000).toString(),
                ack: true,
            });
        }

        if (aDoorbell.name) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.name`, {
                type: 'state',
                common: {
                    name: 'Doorbell name',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.name`, { val: aDoorbell.name, ack: true });
        }

        if (aDoorbell.sd_status) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.sd_status`, {
                type: 'state',
                common: {
                    name: 'SD card State (on/off)',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.sd_status`, {
                val: SDSubtypes[aDoorbell.sd_status],
                ack: true,
            });
        }

        if (aDoorbell.alim_status) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.alim_status`, {
                type: 'state',
                common: {
                    name: 'Power Supply State (on/off)',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.alim_status`, {
                val: AlimentationSubtypes[aDoorbell.alim_status],
                ack: true,
            });
        }

        if (aDoorbell.room_id) {
            const roomName = aParentRooms.find(r => r.id === aDoorbell.room_id);
            if (roomName) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.room`, {
                    type: 'state',
                    common: {
                        name: 'Doorbell Room',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });

                await this.adapter.setStateAsync(`${infoPath}.room`, { val: roomName.name, ack: true });
            }
        }

        for (const e of DoorbellEvents) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${e}`, {
                type: 'channel',
                common: {
                    name: e,
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${e}.LastEventId`, {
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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${e}.LastEvent`, {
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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${e}.snapshot_url`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.ring`, {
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
        if (!this.ringInitialized.has(fullPath)) {
            this.ringInitialized.add(fullPath);
            const ringState = await this.adapter.getStateAsync(`${fullPath}.ring`);
            if (ringState && ringState.val === true) {
                await this.adapter.setStateAsync(`${fullPath}.ring`, { val: false, ack: true });
            }
        }

        const deviceEventPath = `${aParent}.LastEventData.${aDoorbell.id.replace(/:/g, '-')}.`;

        // create sub-states for Doorbell
        await this.adapter.extendOrSetObjectNotExistsAsync(
            `${deviceEventPath.substring(0, deviceEventPath.length - 1)}`,
            {
                type: 'channel',
                common: {
                    name: 'Events',
                },
                native: {},
            },
        );

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}event`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}time`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}camera_id`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}type`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}typename`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}message`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}snapshot_id`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}snapshot_key`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}snapshot_url`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}vignette_id`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}vignette_key`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}vignette_url`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}event_id`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${deviceEventPath}subevent_id`, {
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
            await this.handlePlace(aHome.place, fullPath);
        }
    }

    private async handlePlace(aPlace: NonNullable<Home['place']>, aParent: string): Promise<void> {
        const fullPath = `${aParent}.place`;

        await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
            type: 'channel',
            common: {
                name: 'place',
            },
        });

        if (aPlace.city) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.city`, {
                type: 'state',
                common: {
                    name: 'city',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${fullPath}.city`, { val: aPlace.city, ack: true });
        }

        if (aPlace.country) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.country`, {
                type: 'state',
                common: {
                    name: 'country',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${fullPath}.country`, { val: aPlace.country, ack: true });
        }

        if (aPlace.timezone) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.timezone`, {
                type: 'state',
                common: {
                    name: 'timezone',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${fullPath}.timezone`, { val: aPlace.timezone, ack: true });
        }
    }
}
