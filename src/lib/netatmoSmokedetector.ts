import { idName } from './ids';
import type { NetatmoApi } from './netatmoLib';
import type { Home, HomeModule, HomesData, WebhookAlert } from './netatmoTypes';
import type { NetatmoAdapter } from './types';
import * as deviceStatus from './deviceStatus';
import { EventEmitterBridge } from './eventEmitterBridge';
import * as polledEvents from './polledEvents';
import type { PolledEventOptions } from './polledEvents';

const SmokeDetectorSubtypes: Record<number, string> = {
    0: 'OK',
    1: 'Alarm',
};

const SoundSubtypes: Record<number, string> = {
    0: 'OK',
    1: 'Failed',
};

const TamperedSubtypes: Record<number, string> = {
    0: 'OK',
    1: 'Failed',
};

const WifiSubtypes: Record<number, string> = {
    0: 'Failed',
    1: 'OK',
};

const BatterySubtypes: Record<number, string> = {
    0: 'LOW',
    1: 'Very LOW',
};

const ChamberSubtypes: Record<number, string> = {
    0: 'Clean',
    1: 'Dustiy',
};

const HushSubtypes: Record<number, string> = {
    0: 'Loud',
    1: 'Silent',
};

const SmokeDetectorEvents = [
    'sound_test',
    'detection_chamber_status',
    'battery_status',
    'wifi_status',
    'tampered',
    'smoke',
    'hush',
];

/** Smoke alarms: homes data with gateway type NSD, realtime events via iot instance */
export class NetatmoSmokedetector {
    private readonly api: NetatmoApi;
    private readonly adapter: NetatmoAdapter;
    private readonly EventTime: number;
    private finalized = false;
    private homeIds: string[] = [];
    private moduleIds: string[] = [];
    private eeB: EventEmitterBridge | null = null;

    /**
     * @param api Netatmo API of the instance
     * @param adapter adapter instance
     */
    constructor(api: NetatmoApi, adapter: NetatmoAdapter) {
        this.api = api;
        this.adapter = adapter;
        this.EventTime = this.adapter.config.event_time ? this.adapter.config.event_time : 12;
    }

    /** Registers the realtime events */
    init(): void {
        this.eeB = EventEmitterBridge.get(this.api, this.adapter);
        this.adapter.log.info(`Smoke-Detector: Registering realtime events with iot instance`);
        this.eeB.on('alert', (data: WebhookAlert) => void this.onSocketAlert(data));
    }

    /** Stops the module (adapter stop or new login) */
    finalize(): void {
        this.finalized = true;
        if (this.eeB) {
            this.adapter.log.info('Smoke-Detector: Unregistering realtime events');
            this.eeB.destructor();
            this.eeB = null;
        }
    }

    /** Reads the data of the homes and writes the states */
    async requestUpdateSmokedetector(): Promise<void> {
        let data: HomesData;
        try {
            data = await this.api.homedataExtended(['NSD']);
        } catch (err) {
            !this.finalized && this.api.reportResult('Smoke alarm', err);
            return;
        }
        if (this.finalized) {
            return;
        }
        this.api.reportResult('Smoke alarm', null);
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
                    this.adapter.log.debug(`Get Smoke Detectors for Home ${h}: ${JSON.stringify(aHome)}`);

                    await this.handleHome(aHome);
                    // events from the regular update, also without iot instance (#190)
                    await polledEvents.applyPolledEvents(this.adapter, aHome, SmokeDetectorEvents, (d, o) =>
                        this.onSocketAlert(d, o),
                    );
                }
            }
        } catch (err) {
            this.adapter.log.error(`Smoke alarm: ${err.message}`);
        }
    }

    /**
     * Handles an event, in realtime from the iot instance or from the regular update.
     *
     * @param data event data (realtime push format)
     * @param [options] set for events from the regular update
     */
    private async onSocketAlert(data: WebhookAlert, options?: PolledEventOptions): Promise<void> {
        if (
            !data ||
            !data.home_id ||
            !data.device_id ||
            !this.moduleIds.includes(data.device_id) ||
            data.event_type === undefined
        ) {
            this.adapter.log.debug(`new alarm (smoke) IGNORE ${JSON.stringify(data)}`);
            return;
        }
        this.adapter.log.debug(`new alarm (smoke) ${JSON.stringify(data)}`);

        const polled = !!(options && options.polled);
        const eventDate = polled ? options.eventTime : new Date();
        const now = eventDate.getTime();
        // an old event from the regular update must not show an alarm as active
        const isRecent = !polled || Date.now() - eventDate.getTime() < this.EventTime * 60 * 60 * 1000;

        if (data) {
            const path = `${data.home_id.replace(/:/g, '-')}.lastEventData.`; // formatName(data.home_name) + '.lastEventData.';
            const devicePath = `${data.home_id.replace(/:/g, '-')}.${data.device_id.replace(/:/g, '-')}.`;
            if (SmokeDetectorEvents.includes(data.event_type)) {
                const homeLast = polled ? await this.adapter.getStateAsync(`${path}lastEvent`) : null;
                const homeLastTs = polledEvents.toMs(homeLast?.val);
                if (!polled || isNaN(homeLastTs) || homeLastTs <= eventDate.getTime()) {
                    await this.adapter.setStateAsync(`${path}lastPushType`, { val: data.push_type, ack: true });
                    await this.adapter.setStateAsync(`${path}lastEventType`, { val: data.event_type, ack: true });
                    await this.adapter.setStateAsync(`${path}lastEventDeviceId`, { val: data.device_id, ack: true });
                    await this.adapter.setStateAsync(`${path}lastEventId`, { val: data.event_id, ack: true });
                    await this.adapter.setStateAsync(`${path}lastEvent`, { val: now, ack: true });
                }

                await this.adapter.setStateAsync(`${devicePath}${idName(data.event_type)}.lastEvent`, {
                    val: now,
                    ack: true,
                });
                await this.adapter.setStateAsync(`${devicePath}${idName(data.event_type)}.lastEventId`, {
                    val: data.event_id,
                    ack: true,
                });
                if (data.event_type === 'smoke') {
                    await this.adapter.setStateAsync(`${devicePath}${idName(data.event_type)}.subType`, {
                        val: SmokeDetectorSubtypes[data.sub_type ?? -1] ?? null,
                        ack: true,
                    });
                } else if (data.event_type === 'wifi_status') {
                    await this.adapter.setStateAsync(`${devicePath}${idName(data.event_type)}.subType`, {
                        val: WifiSubtypes[data.sub_type ?? -1] ?? null,
                        ack: true,
                    });
                } else if (data.event_type === 'sound_test') {
                    await this.adapter.setStateAsync(`${devicePath}${idName(data.event_type)}.subType`, {
                        val: SoundSubtypes[data.sub_type ?? -1] ?? null,
                        ack: true,
                    });
                } else if (data.event_type === 'tampered') {
                    await this.adapter.setStateAsync(`${devicePath}${idName(data.event_type)}.subType`, {
                        val: TamperedSubtypes[data.sub_type ?? -1] ?? null,
                        ack: true,
                    });
                } else if (data.event_type === 'battery_status') {
                    await this.adapter.setStateAsync(`${devicePath}${idName(data.event_type)}.subType`, {
                        val: BatterySubtypes[data.sub_type ?? -1] ?? null,
                        ack: true,
                    });
                } else if (data.event_type === 'detection_chamber_status') {
                    await this.adapter.setStateAsync(`${devicePath}${idName(data.event_type)}.subType`, {
                        val: ChamberSubtypes[data.sub_type ?? -1] ?? null,
                        ack: true,
                    });
                } else if (data.event_type === 'hush') {
                    await this.adapter.setStateAsync(`${devicePath}${idName(data.event_type)}.subType`, {
                        val: HushSubtypes[data.sub_type ?? -1] ?? null,
                        ack: true,
                    });
                }

                let active = false;
                if ((data.sub_type || 0) > 0 && isRecent) {
                    active = true;
                }
                const activeId = `${devicePath}${idName(data.event_type)}.active`;
                await this.adapter.setStateAsync(activeId, { val: active, ack: true });
                if (active) {
                    // reset event after 10 sec
                    this.adapter.setTimeout(
                        () => !this.finalized && this.adapter.setState(activeId, { val: false, ack: true }),
                        10 * 1000,
                    );
                }
            } else {
                void this.requestUpdateSmokedetector();
            }
        }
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.lastEventData`, {
            type: 'channel',
            common: {
                name: 'LastEventData',
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.lastEventData.lastPushType`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.lastEventData.lastEventId`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.lastEventData.lastEventType`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.lastEventData.lastEventDeviceId`, {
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

        await this.adapter.extendOrSetObjectNotExistsAsync(`${homeId}.lastEventData.lastEvent`, {
            type: 'state',
            common: {
                name: 'LastEvent',
                type: 'number',
                role: 'date',
                read: true,
                write: false,
            },
            native: {
                id: aHome.id,
            },
        });

        if (aHome.modules) {
            for (const aSmokeDetector of aHome.modules) {
                if (aSmokeDetector.id) {
                    this.moduleIds.push(aSmokeDetector.id);
                    await this.handleSmokeDetector(aSmokeDetector, aHome);
                }
            }
        }
    }

    private async handleSmokeDetector(aSmokeDetector: HomeModule, aHome: Home): Promise<void> {
        const aParent = aHome.id.replace(/:/g, '-'); // formatName(aHome.name);
        const fullPath = `${aParent}.${aSmokeDetector.id.replace(/:/g, '-')}`;
        const infoPath = `${fullPath}.info`;

        await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
            type: 'device',
            common: {
                name: aSmokeDetector.name || aSmokeDetector.id,
            },
            native: {
                id: aSmokeDetector.id,
                type: aSmokeDetector.type,
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(infoPath, {
            type: 'channel',
            common: {
                name: `${aSmokeDetector.name || aSmokeDetector.id} Info`,
            },
            native: {},
        });

        await deviceStatus.updateDeviceStatus(this.adapter, infoPath, aSmokeDetector);

        if (aSmokeDetector.id) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.id`, {
                type: 'state',
                common: {
                    name: 'SmokeDetector ID',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${infoPath}.id`, { val: aSmokeDetector.id, ack: true });
        }

        if (aSmokeDetector.name) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.name`, {
                type: 'state',
                common: {
                    name: 'SmokeDetector name',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.name`, { val: aSmokeDetector.name, ack: true });
        }

        if (aSmokeDetector.last_setup) {
            await this.adapter.setObjectNotExistsAsync(`${infoPath}.lastSetup`, {
                type: 'state',
                common: {
                    name: 'SmokeDetector setup date',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
                native: {},
            });

            await this.adapter.setStateAsync(`${infoPath}.lastSetup`, {
                val: aSmokeDetector.last_setup * 1000,
                ack: true,
            });
        }

        for (const e of SmokeDetectorEvents) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${idName(e)}`, {
                type: 'channel',
                common: {
                    name: e,
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${idName(e)}.lastEventId`, {
                type: 'state',
                common: {
                    name: 'LastEventId',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${idName(e)}.lastEvent`, {
                type: 'state',
                common: {
                    name: 'LastEvent',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
                native: {
                    id: aHome.id,
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${idName(e)}.subType`, {
                type: 'state',
                common: {
                    name: 'SubType',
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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.${idName(e)}.active`, {
                type: 'state',
                common: {
                    name: 'active',
                    type: 'boolean',
                    // the alarm itself gets the alarm role, the other event types stay indicators
                    role: e === 'smoke' ? 'sensor.alarm.fire' : 'indicator',
                    read: true,
                    write: false,
                },
                native: {
                    id: aHome.id,
                },
            });
        }

        // Initialize SmokeDetector Place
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
