import type { NetatmoApi } from './netatmoLib';
import type { Home, HomeModule, HomesData } from './netatmoTypes';
import type { NetatmoAdapter } from './types';
import * as deviceStatus from './deviceStatus';

/** Bubendorff shutters: homes data with gateway type NBG */
export class NetatmoBubendorff {
    private readonly api: NetatmoApi;
    private readonly adapter: NetatmoAdapter;
    private homeIds: string[] = [];
    private moduleIds: string[] = [];
    private updateTimer: ioBroker.Timeout | undefined | null = null;
    private finalized = false;

    /**
     * @param api Netatmo API of the instance
     * @param adapter adapter instance
     */
    constructor(api: NetatmoApi, adapter: NetatmoAdapter) {
        this.api = api;
        this.adapter = adapter;
    }

    /** Stops the module (adapter stop or new login) */
    finalize(): void {
        this.finalized = true;
        if (this.updateTimer) {
            this.adapter.clearTimeout(this.updateTimer);
            this.updateTimer = null;
        }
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
            this.updateTimer && this.adapter.clearTimeout(this.updateTimer);
            this.updateTimer = this.adapter.setTimeout(async () => {
                await this.requestUpdateBubendorff(true);
                this.updateTimer && this.adapter.clearTimeout(this.updateTimer);
                this.updateTimer = this.adapter.setTimeout(async () => {
                    this.updateTimer && this.adapter.clearTimeout(this.updateTimer);
                    this.updateTimer = null;
                    await this.requestUpdateBubendorff(true);
                }, 15000);
            }, 2000);
        }
    }

    /**
     * Reads the data of the homes and writes the states.
     *
     * @param ignoreTimer update even if a delayed update after switching is planned
     */
    async requestUpdateBubendorff(ignoreTimer?: boolean): Promise<void> {
        if (this.updateTimer && !ignoreTimer) {
            this.adapter.log.debug('Update already scheduled');
            return;
        }

        let data: HomesData;
        try {
            data = await this.api.homedataExtended(['NBG']);
        } catch (err) {
            !this.finalized && this.api.reportResult('Bubendorff', err);
            return;
        }
        if (this.finalized) {
            return;
        }
        this.api.reportResult('Bubendorff', null);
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
                    this.adapter.log.debug(`Get Shutter for Home ${h}: ${JSON.stringify(aHome)}`);

                    await this.handleHome(aHome);
                }
            }
        } catch (err) {
            this.adapter.log.error(`Bubendorff: ${err.message}`);
        }
    }

    private async handleHome(aHome: Home): Promise<void> {
        const homeId = aHome.id.replace(/:/g, '-'); //formatName(aHome.name);

        this.homeIds.push(aHome.id);

        await this.adapter.extendOrSetObjectNotExistsAsync(homeId, {
            type: 'folder',
            common: {
                name: aHome.name || aHome.id,
            },
            native: {
                id: aHome.id,
            },
        });

        if (aHome.modules) {
            for (const aRollerShutter of aHome.modules) {
                if (aRollerShutter.id) {
                    this.moduleIds.push(aRollerShutter.id);
                    await this.handleRollerShutter(aRollerShutter, aHome);
                }
            }
        }
    }

    private async handleRollerShutter(aRollerShutter: HomeModule, aHome: Home): Promise<void> {
        const aParent = aHome.id.replace(/:/g, '-'); // formatName(aHome.name);
        const aParentRooms = aHome.rooms || [];
        const fullPath = `${aParent}.${aRollerShutter.id.replace(/:/g, '-')}`;
        const infoPath = `${fullPath}.info`;

        await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
            type: 'device',
            common: {
                name: aRollerShutter.name || aRollerShutter.id,
            },
            native: {
                id: aRollerShutter.id,
                type: aRollerShutter.type,
                bridge: aRollerShutter.bridge,
            },
        });

        await this.adapter.extendOrSetObjectNotExistsAsync(infoPath, {
            type: 'channel',
            common: {
                name: `${aRollerShutter.name || aRollerShutter.id} Info`,
            },
            native: {},
        });

        await deviceStatus.updateDeviceStatus(this.adapter, infoPath, aRollerShutter, { skip: ['wifi_strength'] });

        if (aRollerShutter.id) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.id`, {
                type: 'state',
                common: {
                    name: `${aRollerShutter.name || aRollerShutter.id} ID`,
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${infoPath}.id`, { val: aRollerShutter.id, ack: true });
        }

        if (aRollerShutter.setup_date) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.setupDate`, {
                type: 'state',
                common: {
                    name: `${aRollerShutter.name || aRollerShutter.id} Setup date`,
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.setupDate`, {
                val: aRollerShutter.setup_date * 1000,
                ack: true,
            });
        }

        if (aRollerShutter.name) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.name`, {
                type: 'state',
                common: {
                    name: `${aRollerShutter.name || aRollerShutter.id} Name`,
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.name`, { val: aRollerShutter.name, ack: true });
        }

        if (aRollerShutter.wifi_strength) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.wifiStrength`, {
                type: 'state',
                common: {
                    name: `${aRollerShutter.name || aRollerShutter.id} Wifi Strength`,
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${infoPath}.wifiStrength`, {
                val: aRollerShutter.wifi_strength,
                ack: true,
            });
        }

        await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.isBridge`, {
            type: 'state',
            common: {
                name: `${aRollerShutter.name || aRollerShutter.id} Is Bridge?`,
                type: 'boolean',
                role: 'indicator',
                read: true,
                write: false,
            },
        });

        await this.adapter.setStateAsync(`${infoPath}.isBridge`, { val: !!aRollerShutter.modules_bridged, ack: true });

        if (aRollerShutter.room_id) {
            const roomName = (aParentRooms || []).find(r => r.id === aRollerShutter.room_id);
            if (roomName) {
                await this.adapter.extendOrSetObjectNotExistsAsync(`${infoPath}.room`, {
                    type: 'state',
                    common: {
                        name: `${aRollerShutter.name || aRollerShutter.id} Room`,
                        type: 'string',
                        role: 'text',
                        read: true,
                        write: false,
                    },
                });

                await this.adapter.setStateAsync(`${infoPath}.room`, { val: roomName.name, ack: true });
            }
        }

        if (!aRollerShutter.modules_bridged) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.currentPosition`, {
                type: 'state',
                common: {
                    name: `${aRollerShutter.name || aRollerShutter.id} Current Position`,
                    type: 'number',
                    role: 'value.blind',
                    unit: '%',
                    read: true,
                    write: false,
                },
            });
            // Netatmo sends no positions for a shutter it cannot reach
            if (typeof aRollerShutter.current_position === 'number') {
                await this.adapter.setStateAsync(`${fullPath}.currentPosition`, {
                    val: aRollerShutter.current_position,
                    ack: true,
                });
            }

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.targetPosition`, {
                type: 'state',
                common: {
                    name: `${aRollerShutter.name || aRollerShutter.id} Target Position`,
                    type: 'number',
                    role: 'level',
                    read: true,
                    write: true,
                    min: -2,
                    max: 100,
                    unit: '%',
                    // -1 = stop, -2 = jalousie mode (shutters with tiltable slats)
                    states: { '-2': 'jalousie mode', '-1': 'stop' },
                    // Do not use the step of the API ('target_position:step', often 100): js-controller rounds
                    // written values to common.step, then -2 (jalousie) or -1 (stop) would become 0 (closed), see #281.
                    step: 1,
                },
                native: {
                    homeId: aHome.id,
                    moduleId: aRollerShutter.id,
                    bridgeId: aRollerShutter.bridge,
                    field: 'target_position',
                    // position step reported by Netatmo, applied to positions 0..100 in main.ts
                    positionStep: aRollerShutter['target_position:step'],
                },
            });
            if (typeof aRollerShutter.target_position === 'number') {
                await this.adapter.setDeviceValue(`${fullPath}.targetPosition`, aRollerShutter.target_position);
            } else {
                await this.adapter.handleMissingDeviceValue(`${fullPath}.targetPosition`);
            }

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.open`, {
                type: 'state',
                common: {
                    name: `${aRollerShutter.name || aRollerShutter.id} Open`,
                    type: 'boolean',
                    role: 'button.open.blind',
                    read: false,
                    write: true,
                },
                native: {
                    homeId: aHome.id,
                    moduleId: aRollerShutter.id,
                    bridgeId: aRollerShutter.bridge,
                    field: 'target_position',
                    setValue: 100,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.open`, { val: false, ack: true });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.close`, {
                type: 'state',
                common: {
                    name: `${aRollerShutter.name || aRollerShutter.id} Close`,
                    type: 'boolean',
                    role: 'button.close.blind',
                    read: false,
                    write: true,
                },
                native: {
                    homeId: aHome.id,
                    moduleId: aRollerShutter.id,
                    bridgeId: aRollerShutter.bridge,
                    field: 'target_position',
                    setValue: 0,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.close`, { val: false, ack: true });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${fullPath}.stop`, {
                type: 'state',
                common: {
                    name: `${aRollerShutter.name || aRollerShutter.id} Stop`,
                    type: 'boolean',
                    role: 'button.stop.blind',
                    read: false,
                    write: true,
                },
                native: {
                    homeId: aHome.id,
                    moduleId: aRollerShutter.id,
                    bridgeId: aRollerShutter.bridge,
                    field: 'target_position',
                    setValue: -1,
                },
            });
            await this.adapter.setStateAsync(`${fullPath}.stop`, { val: false, ack: true });
        }
    }
}
