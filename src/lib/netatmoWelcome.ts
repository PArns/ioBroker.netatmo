import type { NetatmoApi } from './netatmoLib';
import type { EventPicture, Home, HomeEvent, HomeModule, HomePerson, HomesData, WebhookAlert } from './netatmoTypes';
import type { NetatmoAdapter } from './types';
import * as deviceStatus from './deviceStatus';
import { EventEmitterBridge } from './eventEmitterBridge';

const SDSubtypes: Record<number, string> = {
    1: 'Missing SD Card',
    2: 'SD Card inserted',
    3: 'SD Card formatted',
    4: 'Working SD Card',
    5: 'Defective SD Card',
    6: 'Incompatible SD Card speed',
    7: 'Insufficient SD Card space',
};

const AlimentationSubtypes: Record<number, string> = {
    1: 'incorrect power adapter',
    2: 'correct power adapter',
};

/** Subtypes of the home_alarm event (siren) */
const SirenSoundingSubtypes: Record<number, string> = {
    0: 'the module stopped sounding',
    1: 'the module is sounding',
};

/** Webhook events of the door and window tags (NACamDoorTag), value = number in LastEventData.<camera>.type */
const TAG_EVENT_TYPES: Record<string, number> = { tag_big_move: 4, tag_small_move: 5, tag_open: 6 };

/** Number of the home_alarm event in LastEventData.<camera>.type */
const HOME_ALARM_TYPE = 7;

/** Data of the sendTo commands setAway and setHome */
export interface PresenceCommand {
    homeId?: string;
    personsId?: string | string[];
}

/** Cameras (Welcome, Presence) and door tags: homes data with gateway types NACamera, NOC, NACamDoorTag */
export class NetatmoWelcome {
    private readonly api: NetatmoApi;
    private readonly adapter: NetatmoAdapter;
    /** minutes between two cleanups of old events and unknown persons */
    private readonly cleanUpInterval: number;
    private readonly EventTime: number;
    private readonly UnknownPersonTime: number;
    private readonly eventCleanUpTimer: Record<string, ioBroker.Interval | undefined> = {};
    private readonly personCleanUpTimer: Record<string, ioBroker.Interval | undefined> = {};
    private knownPeople: HomePerson[] = [];
    private homeIds: string[] = [];
    private moduleIds: string[] = [];
    private finalized = false;
    private eeB: EventEmitterBridge | null = null;
    /** VPN URL of the last handled camera */
    private camera_vpn: string | undefined;

    /**
     * @param api Netatmo API of the instance
     * @param adapter adapter instance
     */
    constructor(api: NetatmoApi, adapter: NetatmoAdapter) {
        this.api = api;
        this.adapter = adapter;
        this.cleanUpInterval = Number(this.adapter.config.cleanup_interval) || 60;
        this.EventTime = this.adapter.config.event_time ? this.adapter.config.event_time : 12;
        this.UnknownPersonTime = this.adapter.config.unknown_person_time ? this.adapter.config.unknown_person_time : 24;
    }

    /** Registers the realtime events */
    init(): void {
        this.eeB = EventEmitterBridge.get(this.api, this.adapter);
        this.adapter.log.info(`Welcome: Registering realtime events with iot instance`);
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
            this.adapter.log.info('Welcome: Unregistering realtime events');
            this.eeB.destructor();
            this.eeB = null;
        }
        Object.keys(this.eventCleanUpTimer).forEach(id => this.adapter.clearInterval(this.eventCleanUpTimer[id]));
        Object.keys(this.personCleanUpTimer).forEach(id => this.adapter.clearInterval(this.personCleanUpTimer[id]));
    }

    /**
     * Marks persons (or the whole home) as away (sendTo command setAway).
     *
     * @param data homeId (default: all homes) and personsId (one ID or a list, default: whole home)
     * @returns err: text of the errors or null, res: answers of Netatmo
     */
    async setAway(data: PresenceCommand | null | undefined): Promise<{ err: string | null; res: unknown[] }> {
        const homes = data && data.homeId ? [data.homeId] : this.homeIds;
        const persons: (string | undefined)[] =
            data && data.personsId ? ([] as string[]).concat(data.personsId) : [undefined];
        const errs: string[] = [];
        const res: unknown[] = [];
        for (const homeId of homes) {
            for (const personId of persons) {
                try {
                    res.push(await this.api.setPersonsAway(homeId, personId));
                } catch (err) {
                    this.adapter.log.error(`Error on setPersonsAway: ${err.message}`);
                    errs.push(err.message);
                    res.push(undefined);
                }
            }
        }
        return { err: errs.length ? `Errors on setPersonsAway: ${errs.join(', ')}` : null, res };
    }

    /**
     * Marks persons as at home (sendTo command setHome).
     *
     * @param data homeId (default: all homes) and personsId (list of person IDs)
     * @returns err: text of the errors or null, res: answers of Netatmo
     */
    async setHome(data: PresenceCommand | null | undefined): Promise<{ err: string | null; res: unknown[] }> {
        const homes = data && data.homeId ? [data.homeId] : this.homeIds;
        const errs: string[] = [];
        const res: unknown[] = [];
        for (const homeId of homes) {
            try {
                res.push(await this.api.setPersonsHome(homeId, data ? data.personsId : null));
            } catch (err) {
                this.adapter.log.error(`Error on setPersonsHome: ${err.message}`);
                errs.push(err.message);
                res.push(undefined);
            }
        }
        return { err: errs.length ? `Errors on setPersonsHome: ${errs.join(', ')}` : null, res };
    }

    /**
     * Updates the data soon after a value of this module was switched.
     *
     * @param homeId home ID
     * @param moduleId module ID
     */
    situativeUpdate(homeId: string, moduleId?: string): void {
        if (this.finalized) {
            return;
        }
        if (moduleId && this.homeIds.includes(homeId) && this.moduleIds.includes(moduleId)) {
            void this.requestUpdateIndoorCamera();
        }
    }

    /** Reads the data of the homes and writes the states */
    async requestUpdateIndoorCamera(): Promise<void> {
        let data: HomesData;
        try {
            data = await this.api.homedataExtended(['NACamera', 'NOC', 'NACamDoorTag']);
        } catch (err) {
            !this.finalized && this.api.reportResult('Cameras', err);
            return;
        }
        if (this.finalized) {
            return;
        }
        this.api.reportResult('Cameras', null);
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
                    this.adapter.log.debug(`Get Welcome/Presence for Home ${h}: ${JSON.stringify(aHome)}`);

                    await this.handleHome(aHome);

                    const homeId = aHome.id.replace(/:/g, '-'); // formatName(aHome.name);

                    this.eventCleanUpTimer[homeId] =
                        this.eventCleanUpTimer[homeId] ||
                        this.adapter.setInterval(
                            () => void this.cleanUpEvents(homeId),
                            this.cleanUpInterval * 60 * 1000,
                        );

                    this.personCleanUpTimer[homeId] =
                        this.personCleanUpTimer[homeId] ||
                        this.adapter.setInterval(
                            () => void this.cleanUpUnknownPersons(homeId),
                            this.cleanUpInterval * 60 * 1000,
                        );
                }
            }
        } catch (err) {
            this.adapter.log.error(`Cameras: ${err.message}`);
        }
    }

    private async onSocketAlert(data: WebhookAlert): Promise<void> {
        if (
            !data ||
            !data.home_id ||
            !data.device_id ||
            !this.moduleIds.includes(data.device_id) ||
            data.event_type === undefined
        ) {
            this.adapter.log.debug(`new alarm (welcome) IGNORE ${JSON.stringify(data)}`);
            return;
        }
        this.adapter.log.debug(`new alarm (welcome) ${JSON.stringify(data)}`);

        const now = new Date().toISOString();
        let handledEvent = true;

        if (data) {
            const path = `${data.home_id.replace(/:/g, '-')}.LastEventData.`; // formatName(data.home_name) + '.LastEventData.';
            const deviceEventPath = `${path}${data.device_id.replace(/:/g, '-')}.`;
            const devicePath = `${data.home_id.replace(/:/g, '-')}.${data.device_id.replace(/:/g, '-')}.`;

            if (data.event_type === 'person') {
                for (const person of data.persons || []) {
                    let dataPath = '';

                    if (person.is_known) {
                        dataPath = 'LastKnownPersonSeen';
                    } else {
                        dataPath = 'LastUnknownPersonSeen';
                    }

                    await this.adapter.setStateAsync(path + dataPath, { val: now, ack: true });

                    // Set state first ...
                    if (person.is_known) {
                        for (const aPerson of this.knownPeople) {
                            if (aPerson.face && aPerson.face.id === person.face_id) {
                                await this.adapter.setStateAsync(`${path}LastKnownPersonName`, {
                                    val: aPerson.pseudo,
                                    ack: true,
                                });
                                break;
                            }
                        }
                        await this.setPersonAtHome(data.home_id, person.id);
                    }
                }
            } else if (data.event_type === 'movement') {
                await this.adapter.setStateAsync(`${path}LastMovementDetected`, { val: now, ack: true });

                if (data.type) {
                    await this.adapter.setStateAsync(`${path}LastMovementType`, { val: data.type, ack: true });
                } else {
                    await this.adapter.setStateAsync(`${path}LastMovementType`, { val: 'unknown', ack: true });
                }
            } else if (data.event_type === 'human') {
                //add events for Presence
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
            } else if (TAG_EVENT_TYPES[data.event_type] || data.event_type === 'home_alarm') {
                await this.handleTagOrAlarmEvent(deviceEventPath, data, now);
                this.savePicture(
                    devicePath,
                    data.event_type,
                    (data.snapshot && data.snapshot.url) || data.snapshot_url || data.vignette_url,
                );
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
                    void this.requestUpdateIndoorCamera();
                }
            }
            if (handledEvent) {
                await this.adapter.setStateAsync(`${path}LastPushType`, { val: data.push_type, ack: true });
                await this.adapter.setStateAsync(`${path}LastEventType`, { val: data.event_type, ack: true });
                await this.adapter.setStateAsync(`${path}LastEventDeviceId`, { val: data.device_id, ack: true });
                await this.adapter.setStateAsync(`${path}LastEventId`, { val: data.event_id, ack: true });
                await this.adapter.setStateAsync(`${path}LastEvent`, { val: now, ack: true });

                /*await adapter.setStateAsync(`${devicePath}${data.event_type}.LastEvent`, {
                    val: now,
                    ack: true
                });
                await adapter.setStateAsync(`${devicePath}${data.event_type}.LastEventId`, {
                    val: data.event_id,
                    ack: true
                });*/
            }
        }
    }

    /**
     * A known person was seen by a camera: mark the person as at home right away.
     * Without this, atHome only changes with the next regular update (up to 20 minutes).
     *
     * @param homeId Netatmo home ID
     * @param personId Netatmo person ID
     */
    private async setPersonAtHome(homeId: string, personId: string): Promise<void> {
        if (!homeId || !personId) {
            return;
        }
        const personPath = `${homeId.replace(/:/g, '-')}.Persons.Known.${personId}`;
        // only persons already created by the regular update, no objects from webhook data
        if (!(await this.adapter.getObjectAsync(`${personPath}.atHome`))) {
            return;
        }
        await this.adapter.setStateAsync(`${personPath}.atHome`, { val: true, ack: true });
        await this.adapter.setStateAsync(`${personPath}.out_of_sight`, { val: false, ack: true });
    }

    /**
     * Writes a webhook event of a door/window tag or of the siren into LastEventData of the camera.
     *
     * @param deviceEventPath LastEventData path of the camera, ending with a dot
     * @param data webhook data
     * @param now ISO time of the event
     */
    private async handleTagOrAlarmEvent(deviceEventPath: string, data: WebhookAlert, now: string): Promise<void> {
        const isAlarm = data.event_type === 'home_alarm';
        const snapshotUrl = (data.snapshot && data.snapshot.url) || data.snapshot_url || null;

        await this.adapter.setStateAsync(`${deviceEventPath}event`, { val: true, ack: true });
        await this.adapter.setStateAsync(`${deviceEventPath}time`, { val: now, ack: true });
        await this.adapter.setStateAsync(`${deviceEventPath}camera_id`, {
            val: data.camera_id || data.device_id,
            ack: true,
        });
        await this.adapter.setStateAsync(`${deviceEventPath}type`, {
            val: isAlarm ? HOME_ALARM_TYPE : TAG_EVENT_TYPES[data.event_type!],
            ack: true,
        });
        await this.adapter.setStateAsync(`${deviceEventPath}typename`, { val: data.event_type, ack: true });
        await this.adapter.setStateAsync(`${deviceEventPath}message`, { val: data.message || null, ack: true });
        await this.adapter.setStateAsync(`${deviceEventPath}snapshot_url`, { val: snapshotUrl, ack: true });
        await this.adapter.setStateAsync(`${deviceEventPath}event_id`, { val: data.event_id || null, ack: true });

        await deviceStatus.writeState(
            this.adapter,
            `${deviceEventPath}module_id`,
            { name: 'module_id (tag or siren)', type: 'string', role: 'text' },
            data.module_id || null,
        );
        if (isAlarm) {
            await deviceStatus.writeState(
                this.adapter,
                `${deviceEventPath}sub_type`,
                { name: 'sub_type (siren)', type: 'number', role: 'value' },
                typeof data.sub_type === 'number' ? data.sub_type : null,
            );
            await deviceStatus.writeState(
                this.adapter,
                `${deviceEventPath}sub_type_text`,
                { name: 'sub_type as text (siren)', type: 'string', role: 'text' },
                SirenSoundingSubtypes[data.sub_type ?? -1] || null,
            );
        }
        this.adapter.log.debug(`${data.event_type} event: ${data.message || ''}`);
    }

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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastMovementDetected`, {
            type: 'state',
            common: {
                name: 'LastMovementDetected',
                type: 'string',
                role: 'date',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastKnownPersonSeen`, {
            type: 'state',
            common: {
                name: 'LastKnownPersonSeen',
                type: 'string',
                role: 'date',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastMovementType`, {
            type: 'state',
            common: {
                name: 'LastMovementType',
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastKnownPersonName`, {
            type: 'state',
            common: {
                name: 'LastKnownPersonName',
                type: 'string',
                role: 'text',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.LastEventData.LastUnknownPersonSeen`, {
            type: 'state',
            common: {
                name: 'LastUnknownPersonSeen',
                type: 'string',
                role: 'date',
                read: true,
                write: false,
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

        if (aHome.modules) {
            for (const aCamera of aHome.modules) {
                if (aCamera.id) {
                    this.moduleIds.push(aCamera.id);
                    await this.handleCamera(aCamera, aHome);
                }
            }
        }

        if (aHome.persons) {
            this.knownPeople = [];

            for (const aPerson of aHome.persons) {
                await this.handlePerson(aPerson, homeId);
            }
        }

        if (aHome.events) {
            let latestEventDate = 0;
            let latestEvent = null;

            for (const aEvent of aHome.events) {
                const eventDate = aEvent.time * 1000;

                this.adapter.log.debug(`Handle Event: ${JSON.stringify(aEvent)}`);
                await this.handleEvent(aEvent, homeId, aHome.modules || []);
                if (eventDate > latestEventDate) {
                    latestEventDate = eventDate;
                    latestEvent = aEvent;
                }
            }

            if (latestEvent) {
                await this.adapter.setStateAsync(`${homeId}.LastEventData.LastEventId`, {
                    val: latestEvent.id,
                    ack: true,
                });
            }
        }
    }

    private async handleCamera(aCamera: HomeModule, aHome: Home): Promise<void> {
        const aParent = aHome.id.replace(/:/g, '-'); // formatName(aHome.name);
        const fullPath = `${aParent}.${aCamera.id.replace(/:/g, '-')}`;
        const infoPath = `${fullPath}.info`;
        const livePath = `${fullPath}.live`;

        await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
            type: 'device',
            common: {
                name: aCamera.name || aCamera.id,
            },
            native: {
                id: aCamera.id,
                type: aCamera.type,
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(infoPath, {
            type: 'channel',
            common: {
                name: `${aCamera.name || aCamera.id} Info`,
            },
            native: {},
        });

        await deviceStatus.updateDeviceStatus(this.adapter, infoPath, aCamera);

        await this.adapter.extendOrSetObjectNotExistsAsync(livePath, {
            type: 'channel',
            common: {
                name: `${aCamera.name || aCamera.id} Live`,
            },
            native: {},
        });

        if (aCamera.id) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.id`, {
                type: 'state',
                common: {
                    name: 'Camera ID',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${infoPath}.id`, { val: aCamera.id, ack: true });
        }

        if (aCamera.monitoring) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.monitoring`, {
                type: 'state',
                common: {
                    name: 'Monitoring State (on/off)',
                    type: 'string',
                    states: { on: 'on', off: 'off' },
                    role: 'state',
                    read: true,
                    write: true,
                },
                native: {
                    homeId: aHome.id,
                    moduleId: aCamera.id,
                    field: 'monitoring',
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.monitoring`, { val: aCamera.monitoring, ack: true });
        }

        if (aCamera.status) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.status`, {
                type: 'state',
                common: {
                    name: 'Status (on/off)',
                    type: 'string',
                    states: { on: 'on', off: 'off' },
                    role: 'state',
                    read: true,
                    write: true,
                },
                native: {
                    homeId: aHome.id,
                    moduleId: aCamera.id,
                    field: 'status',
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.status`, { val: aCamera.status, ack: true });
        }

        if (aCamera.floodlight) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.floodlight`, {
                type: 'state',
                common: {
                    name: 'Floodlight State (on/off/auto)',
                    type: 'string',
                    states: { on: 'on', off: 'off', auto: 'auto' },
                    role: 'state',
                    read: true,
                    write: true,
                },
                native: {
                    homeId: aHome.id,
                    moduleId: aCamera.id,
                    field: 'floodlight',
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.floodlight`, { val: aCamera.floodlight, ack: true });
        }

        if (aCamera.sd_status) {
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
                val: SDSubtypes[aCamera.sd_status],
                ack: true,
            });
        }

        if (aCamera.alim_status) {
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
                val: AlimentationSubtypes[aCamera.alim_status],
                ack: true,
            });
        }

        if (aCamera.name) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.name`, {
                type: 'state',
                common: {
                    name: 'Camera name',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.name`, { val: aCamera.name, ack: true });
        }

        if (aCamera.vpn_url) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${livePath}.picture`, {
                type: 'state',
                common: {
                    name: 'Live camera picture URL',
                    type: 'string',
                    role: 'url.cam',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${livePath}.stream`, {
                type: 'state',
                common: {
                    name: 'Live camera picture URL',
                    type: 'string',
                    role: 'url.cam',
                    read: true,
                    write: false,
                },
            });

            this.camera_vpn = aCamera.vpn_url;

            await this.adapter.setStateAsync(`${livePath}.picture`, {
                val: `${aCamera.vpn_url}/live/snapshot_720.jpg`,
                ack: true,
            });
            await this.adapter.setStateAsync(`${livePath}.stream`, {
                val: `${aCamera.vpn_url}${aCamera.is_local ? '/live/index_local.m3u8' : '/live/index.m3u8'}`,
                ack: true,
            });
        }

        const deviceEventPath = `${aParent}.LastEventData.${aCamera.id.replace(/:/g, '-')}.`;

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

        // create sub-states for Presence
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

        // Initialize Camera Place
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

    private async handlePerson(aPerson: HomePerson, aParent: string): Promise<void> {
        const personId = aPerson.id;
        let bKnown = true;
        let cleanupDate = new Date().getTime();
        if (!aPerson.pseudo) {
            bKnown = false;
            cleanupDate -= this.UnknownPersonTime * 60 * 60 * 1000;
        }

        const personDate = aPerson.last_seen ? aPerson.last_seen * 1000 : cleanupDate;

        this.adapter.log.debug(
            `handlePerson: ${personId} ${aPerson.pseudo} ${aPerson.last_seen} ${personDate} ${cleanupDate}`,
        );
        if (bKnown || personDate > cleanupDate) {
            let fullPath = `${aParent}.Persons`;

            await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
                type: 'folder',
                common: {
                    name: 'Persons',
                },
            });

            if (bKnown) {
                fullPath += '.Known';
                this.knownPeople.push(aPerson);
            } else {
                fullPath += '.Unknown';
            }

            await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
                type: 'folder',
                common: {
                    name: fullPath,
                },
            });

            fullPath += `.${personId}`;

            await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
                type: 'channel',
                common: {
                    name: aPerson.pseudo || fullPath,
                },
                native: {
                    id: personId,
                },
            });

            if (aPerson.id) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.id`, {
                    type: 'state',
                    common: {
                        name: 'Person ID',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.id`, { val: aPerson.id, ack: true });
            }

            if (aPerson.pseudo) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.name`, {
                    type: 'state',
                    common: {
                        name: 'Person Name',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.name`, { val: aPerson.pseudo, ack: true });
            }

            if (aPerson.out_of_sight !== undefined) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.out_of_sight`, {
                    type: 'state',
                    common: {
                        name: 'Person out of sight (true/false)',
                        type: 'boolean',
                        role: 'indicator',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.out_of_sight`, { val: aPerson.out_of_sight, ack: true });

                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.atHome`, {
                    type: 'state',
                    common: {
                        name: 'Person at home (true/false)',
                        type: 'boolean',
                        role: 'indicator',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.atHome`, { val: !aPerson.out_of_sight, ack: true });
            }

            if (aPerson.last_seen) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.last_seen`, {
                    type: 'state',
                    common: {
                        name: 'Last seen',
                        type: 'number',
                        role: 'date',
                        read: true,
                        write: false,
                    },
                });

                await this.adapter.setStateAsync(`${fullPath}.last_seen`, {
                    val: aPerson.last_seen * 1000,
                    ack: true,
                });
            }

            if (aPerson.face !== undefined) {
                await this.handleFace(aPerson.face, fullPath);
            }
        }
    }

    private async handleFace(aFace: NonNullable<HomePerson['face']>, aParent: string): Promise<void> {
        const fullPath = aParent;

        if (aFace.id) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.face_id`, {
                type: 'state',
                common: {
                    name: 'Face ID',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.face_id`, { val: aFace.id, ack: true });
        }

        if (aFace.key) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.face_key`, {
                type: 'state',
                common: {
                    name: 'Face Key',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.face_key`, { val: aFace.key, ack: true });
        }

        if (aFace.id && aFace.key) {
            const imageUrl = `https://api.netatmo.com/api/getcamerapicture?image_id=${aFace.id}&key=${aFace.key}`;

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.face_url`, {
                type: 'state',
                common: {
                    name: 'Face Url',
                    type: 'string',
                    role: 'url',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${fullPath}.face_url`, {
                val: imageUrl,
                ack: true,
            });
        }

        if (aFace.version) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.face_version`, {
                type: 'state',
                common: {
                    name: 'Version',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.face_version`, { val: aFace.version, ack: true });
        }
    }

    private async handleEvent(aEvent: HomeEvent, aParent: string, aCameraList: HomeModule[]): Promise<void> {
        const cleanupDate = new Date().getTime() - this.EventTime * 60 * 60 * 1000;
        const eventDate = aEvent.time ? aEvent.time * 1000 : cleanupDate;

        if (cleanupDate < eventDate) {
            let fullPath = `${aParent}.Events`;
            let camera: HomeModule | null = null;

            await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
                type: 'folder',
                common: {
                    name: 'Events',
                },
            });

            fullPath += `.${aEvent.id}`;

            await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
                type: 'channel',
                common: {
                    name: aEvent.id,
                },
                native: {
                    id: `Events.${aEvent.id}`,
                },
            });

            if (aEvent.id) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.id`, {
                    type: 'state',
                    common: {
                        name: 'Event ID',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.id`, { val: aEvent.id, ack: true });
            }

            if (aEvent.message) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.message`, {
                    type: 'state',
                    common: {
                        name: 'Message',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.message`, { val: aEvent.message, ack: true });
            }

            if (aEvent.type) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.type`, {
                    type: 'state',
                    common: {
                        name: 'Type',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.type`, { val: aEvent.type, ack: true });
            }

            if (aEvent.category) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.category`, {
                    type: 'state',
                    common: {
                        name: 'Category',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.category`, { val: aEvent.category, ack: true });
            }

            if (aEvent.time) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.time`, {
                    type: 'state',
                    common: {
                        name: 'Time',
                        type: 'number',
                        role: 'date',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.time`, {
                    val: aEvent.time * 1000,
                    ack: true,
                });
            }

            if (aEvent.person_id) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.person_id`, {
                    type: 'state',
                    common: {
                        name: 'Person ID',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.person_id`, { val: aEvent.person_id, ack: true });
            }

            // the current API sends the camera as module_id, older answers as camera_id (#178)
            const eventCameraId = aEvent.camera_id || aEvent.module_id;
            if (eventCameraId) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.camera_id`, {
                    type: 'state',
                    common: {
                        name: 'Camera ID',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });

                await this.adapter.setStateAsync(`${fullPath}.camera_id`, { val: eventCameraId, ack: true });

                camera = aCameraList.find(aCamera => aCamera.id === eventCameraId) || null;
            }

            if (aEvent.sub_type) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.sub_type`, {
                    type: 'state',
                    common: {
                        name: 'Sub Type',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.sub_type`, { val: aEvent.sub_type, ack: true });
            }

            if (aEvent.video_id) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.video_id`, {
                    type: 'state',
                    common: {
                        name: 'Video ID',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });

                await this.adapter.setStateAsync(`${fullPath}.video_id`, { val: aEvent.video_id, ack: true });

                if (camera) {
                    await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.video_url`, {
                        type: 'state',
                        common: {
                            name: 'Video URL',
                            type: 'string',
                            role: 'url',
                            read: true,
                            write: false,
                        },
                    });

                    await this.adapter.setStateAsync(`${fullPath}.video_url`, {
                        val: `${camera.vpn_url}/vod/${aEvent.video_id}${camera.is_local ? '/index_local.m3u8' : '/index.m3u8'}`,
                        ack: true,
                    });
                }
            }

            if (aEvent.video_status) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.video_status`, {
                    type: 'state',
                    common: {
                        name: 'Video Status',
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });
                await this.adapter.setStateAsync(`${fullPath}.video_status`, { val: aEvent.video_status, ack: true });
            }

            if (aEvent.is_arrival !== undefined && aEvent.is_arrival !== '') {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.is_arrival`, {
                    type: 'state',
                    common: {
                        name: 'Is Arrival',
                        type: 'boolean',
                        role: 'indicator',
                        read: true,
                        write: false,
                    },
                });

                await this.adapter.setStateAsync(`${fullPath}.is_arrival`, { val: aEvent.is_arrival, ack: true });
            }

            if (aEvent.snapshot) {
                await this.handleSnapshot(aEvent.snapshot, fullPath);
            }

            if (aEvent.vignette) {
                await this.handleVignette(aEvent.vignette, fullPath);
            }

            //add event history for Presence with subevent tree
            if (aEvent.type === 'outdoor') {
                let counter = 0;
                await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.Presence.eventcount`, {
                    type: 'state',
                    common: {
                        name: 'eventcount',
                        type: 'number',
                        role: 'value',
                        read: true,
                        write: false,
                    },
                });
                // the current API sends the sub-events as "subevents", older answers as "event_list" (#178)
                const subEvents = aEvent.subevents || aEvent.event_list;
                // vpn url of the camera of this event; the module variable only holds the last camera
                const vpnUrl = (camera && camera.vpn_url) || this.camera_vpn;
                if (Array.isArray(subEvents)) {
                    for (const aEventList of subEvents) {
                        const EventList = aEventList;
                        const subSnapshot = EventList.snapshot || {};
                        const subVignette = EventList.vignette || {};
                        counter++;
                        await this.adapter.setStateAsync(`${fullPath}.Presence.eventcount`, {
                            val: counter,
                            ack: true,
                        });

                        await this.adapter.extendOrSetObjectNotExistsAsync(
                            `${fullPath}.Presence.event-${counter}.message`,
                            {
                                type: 'state',
                                common: {
                                    name: 'Type',
                                    type: 'string',
                                    role: 'text',
                                    read: true,
                                    write: false,
                                },
                            },
                        );
                        await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.message`, {
                            val: EventList.message,
                            ack: true,
                        });

                        await this.adapter.extendOrSetObjectNotExistsAsync(
                            `${fullPath}.Presence.event-${counter}.type`,
                            {
                                type: 'state',
                                common: {
                                    name: 'Type',
                                    type: 'number',
                                    role: 'value',
                                    read: true,
                                    write: false,
                                },
                            },
                        );

                        if (EventList.type === 'human') {
                            await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.type`, {
                                val: 1,
                                ack: true,
                            });
                        } else if (EventList.type === 'animal') {
                            await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.type`, {
                                val: 2,
                                ack: true,
                            });
                        } else if (EventList.type === 'vehicle') {
                            await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.type`, {
                                val: 3,
                                ack: true,
                            });
                        } else {
                            await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.type`, {
                                val: null,
                                ack: true,
                            });
                        }

                        await this.adapter.extendOrSetObjectNotExistsAsync(
                            `${fullPath}.Presence.event-${counter}.typename`,
                            {
                                type: 'state',
                                common: {
                                    name: 'Type',
                                    type: 'string',
                                    role: 'text',
                                    read: true,
                                    write: false,
                                },
                            },
                        );
                        await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.typename`, {
                            val: EventList.type,
                            ack: true,
                        });

                        await this.adapter.extendOrSetObjectNotExistsAsync(
                            `${fullPath}.Presence.event-${counter}.time`,
                            {
                                type: 'state',
                                common: {
                                    name: 'Time',
                                    type: 'number',
                                    role: 'date',
                                    read: true,
                                    write: false,
                                },
                            },
                        );
                        await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.time`, {
                            val: (EventList.time || aEvent.time) * 1000,
                            ack: true,
                        });

                        // val: (new Date(aEvent.time * 1000)),

                        await this.adapter.extendOrSetObjectNotExistsAsync(
                            `${fullPath}.Presence.event-${counter}.snapshoturl`,
                            {
                                type: 'state',
                                common: {
                                    name: 'Type',
                                    type: 'string',
                                    role: 'url',
                                    read: true,
                                    write: false,
                                },
                            },
                        );

                        await this.adapter.extendOrSetObjectNotExistsAsync(
                            `${fullPath}.Presence.event-${counter}.vignetteurl`,
                            {
                                type: 'state',
                                common: {
                                    name: 'Type',
                                    type: 'string',
                                    role: 'url.cam',
                                    read: true,
                                    write: false,
                                },
                            },
                        );

                        if (subSnapshot.url) {
                            await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.snapshoturl`, {
                                val: subSnapshot.url,
                                ack: true,
                            });
                        } else if (subSnapshot.filename && vpnUrl) {
                            await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.snapshoturl`, {
                                val: `${vpnUrl}/${subSnapshot.filename}`,
                                ack: true,
                            });
                        }
                        if (subVignette.url) {
                            await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.vignetteurl`, {
                                val: subVignette.url,
                                ack: true,
                            });
                        } else if (subVignette.filename && vpnUrl) {
                            await this.adapter.setStateAsync(`${fullPath}.Presence.event-${counter}.vignetteurl`, {
                                val: `${vpnUrl}/${subVignette.filename}`,
                                ack: true,
                            });
                        }
                    }
                }
            }
        }
    }

    private async handleVignette(aVignette: EventPicture, aParent: string): Promise<void> {
        const fullPath = aParent;

        if (aVignette.id) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.vignette_id`, {
                type: 'state',
                common: {
                    name: 'Vignette ID',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.vignette_id`, { val: aVignette.id, ack: true });
        }

        if (aVignette.key) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.vignette_key`, {
                type: 'state',
                common: {
                    name: 'Vignette Key',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.vignette_key`, { val: aVignette.key, ack: true });
        }

        // the current API sends a direct url instead of id/key (#178)
        const vignetteUrl =
            aVignette.url ||
            (aVignette.id && aVignette.key
                ? `https://api.netatmo.com/api/getcamerapicture?image_id=${aVignette.id}&key=${aVignette.key}`
                : null);
        if (vignetteUrl) {
            const imageUrl = vignetteUrl;

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.vignette_url`, {
                type: 'state',
                common: {
                    name: 'Vignette Url',
                    type: 'string',
                    role: 'url.cam',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${fullPath}.vignette_url`, {
                val: imageUrl,
                ack: true,
            });
        }

        if (aVignette.version) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.vignette_version`, {
                type: 'state',
                common: {
                    name: 'Version',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.vignette_version`, { val: aVignette.version, ack: true });
        }
    }

    private async handleSnapshot(aSnapshot: EventPicture, aParent: string): Promise<void> {
        const fullPath = aParent;

        if (aSnapshot.id) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.snapshot_id`, {
                type: 'state',
                common: {
                    name: 'Snapshot ID',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.snapshot_id`, { val: aSnapshot.id, ack: true });
        }

        if (aSnapshot.key) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.snapshot_key`, {
                type: 'state',
                common: {
                    name: 'Snapshot Key',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.snapshot_key`, { val: aSnapshot.key, ack: true });
        }

        // the current API sends a direct url instead of id/key (#178)
        const snapshotUrl =
            aSnapshot.url ||
            (aSnapshot.id && aSnapshot.key
                ? `https://api.netatmo.com/api/getcamerapicture?image_id=${aSnapshot.id}&key=${aSnapshot.key}`
                : null);
        if (snapshotUrl) {
            const imageUrl = snapshotUrl;

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.snapshot_url`, {
                type: 'state',
                common: {
                    name: 'Snapshot Url',
                    type: 'string',
                    role: 'url',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${fullPath}.snapshot_url`, {
                val: imageUrl,
                ack: true,
            });
        }

        if (aSnapshot.version) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.snapshot_version`, {
                type: 'state',
                common: {
                    name: 'Version',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.snapshot_version`, { val: aSnapshot.version, ack: true });
        }
    }

    /**
     * Deletes the events older than the configured event time.
     *
     * @param home object ID of the home
     */
    private async cleanUpEvents(home: string): Promise<void> {
        let objEvents: Record<string, ioBroker.Object>;
        try {
            objEvents = await this.adapter.getForeignObjectsAsync(
                `${this.adapter.namespace}.${home}.Events.*`,
                'channel',
            );
        } catch (err) {
            this.adapter.log.error(`Cleanup: cannot read events: ${err.message}`);
            return;
        }
        const cleanupDate = new Date().getTime() - this.EventTime * 60 * 60 * 1000;
        this.adapter.log.debug(`Cleanup: Found ${Object.keys(objEvents).length} events to cleanup`);
        for (const aEventId of Object.keys(objEvents)) {
            try {
                const stateTime = await this.adapter.getStateAsync(`${aEventId}.time`);
                if (stateTime) {
                    const eventDate = stateTime.val;
                    this.adapter.log.debug(
                        `Cleanup Events: Check time for ${aEventId}: (${String(eventDate)}) ${cleanupDate} > ${String(eventDate)}`,
                    );
                    if (eventDate === null || cleanupDate > Number(eventDate)) {
                        this.adapter.log.info(`Event ${aEventId} expired, so cleanup`);
                        try {
                            await this.adapter.delObjectAsync(aEventId, { recursive: true });
                        } catch {
                            this.adapter.log.warn(
                                `Could not delete object ${aEventId} during cleanup. Please remove yourself.`,
                            );
                        }
                    }
                }
            } catch {
                this.adapter.log.error(`Could not read time for ${aEventId} during cleanup. Please remove yourself.`);
            }
        }
    }

    /**
     * Deletes unknown persons not seen for the configured time.
     *
     * @param home object ID of the home
     */
    private async cleanUpUnknownPersons(home: string): Promise<void> {
        let objPerson: Record<string, ioBroker.Object>;
        try {
            objPerson = await this.adapter.getForeignObjectsAsync(
                `${this.adapter.namespace}.${home}.Persons.Unknown.*`,
                'channel',
            );
        } catch (err) {
            this.adapter.log.error(`Cleanup: cannot read persons: ${err.message}`);
            return;
        }
        const cleanupDate = new Date().getTime() - this.UnknownPersonTime * 60 * 60 * 1000;
        for (const aPersonId of Object.keys(objPerson)) {
            try {
                const stateTime = await this.adapter.getStateAsync(`${aPersonId}.last_seen`);
                if (!stateTime) {
                    continue;
                }
                const personDate = new Date(stateTime.val as number).getTime();
                this.adapter.log.debug(
                    `Cleanup Persons: Check time for ${aPersonId}: (${String(stateTime.val)}) ${cleanupDate} > ${personDate}`,
                );
                if (cleanupDate > personDate) {
                    this.adapter.log.info(`Person ${aPersonId} expired, so cleanup`);
                    await this.adapter.delObjectAsync(aPersonId, { recursive: true });
                }
            } catch {
                this.adapter.log.warn(`Could not delete object ${aPersonId} during cleanup. Please remove yourself.`);
            }
        }
    }
}
