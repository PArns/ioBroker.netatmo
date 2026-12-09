import type { NetatmoApi } from './netatmoLib';
import type { StationDevice } from './netatmoTypes';
import type { NetatmoAdapter } from './types';
import * as deviceStatus from './deviceStatus';
import { calcDewPoint } from './dewPoint';

/** States of the device status, up to 4.1 directly in the Home Coach, since 4.2 in the info channel */
const OLD_STATUS_STATES = ['reachable', 'firmware', 'wifi_status', 'wifi_status_num'];

/** Home Coach: gethomecoachsdata, polled in the group 'coach' */
export class NetatmoCoach {
    private readonly api: NetatmoApi;
    private readonly adapter: NetatmoAdapter;
    private finalized = false;
    /** Paths where the old status states were already removed */
    private readonly migrated = new Set<string>();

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
    }

    /** Reads the data of all Home Coaches and writes the states */
    requestUpdateCoachStation(): void {
        this.api
            .getCoachData()
            .then(
                async data => {
                    if (this.finalized) {
                        return;
                    }
                    this.api.reportResult('Health Coach', null);
                    this.adapter.log.debug(`Get Coach data: ${JSON.stringify(data)}`);
                    await this.adapter.extendOrSetObjectNotExistsAsync('AirQuality', {
                        type: 'folder',
                        common: {
                            name: 'Air quality devices',
                        },
                        native: {},
                    });
                    for (const aDevice of data) {
                        await this.handleDevice(aDevice, 'AirQuality');
                    }
                },
                err => !this.finalized && this.api.reportResult('Health Coach', err),
            )
            .catch(err => this.adapter.log.error(`Health Coach: ${err.message}`));
    }

    private async handleDevice(aDevice: StationDevice, aParent: string): Promise<void> {
        const deviceId = aDevice._id.replace(/:/g, '-'); // formatDeviceName(aDevice.station_name || aDevice.name);
        aParent = aParent ? `${aParent}.${deviceId}` : deviceId;
        await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
            type: 'device',
            common: {
                name: aDevice.station_name || aDevice.name || 'Unnamed',
            },
            native: {
                id: aDevice._id,
                type: aDevice.type,
            },
        });
        await this.handleCoachModule(aDevice, aParent);
    }

    private async handleCoachModule(aModule: StationDevice, aParent: string): Promise<void> {
        for (const aDeviceType of aModule.data_type) {
            switch (aDeviceType) {
                case 'Temperature':
                    await this.handleTemperature(aModule, aParent);
                    break;
                case 'CO2':
                    await this.handleCO2(aModule, aParent);
                    break;
                case 'Humidity':
                    await this.handleHumidity(aModule, aParent);
                    break;
                case 'Noise':
                    await this.handleNoise(aModule, aParent);
                    break;
                case 'Pressure':
                    await this.handlePressure(aModule, aParent);
                    break;
                case 'health_idx':
                    await this.handleHealthIdx(aModule, aParent);
                    break;
                default:
                    this.adapter.log.info(`UNKNOWN DEVICE TYPE: ${aDeviceType} ${JSON.stringify(aModule)}`);
                    break;
            }
        }

        if (
            aModule.dashboard_data &&
            aModule.dashboard_data.Temperature !== undefined &&
            aModule.dashboard_data.Humidity !== undefined
        ) {
            const point = calcDewPoint(
                this.adapter.getElevation(aModule.place, aModule.station_name || aModule.name),
                +aModule.dashboard_data.Temperature,
                +aModule.dashboard_data.Humidity,
            );

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.Temperature.DewPoint`, {
                type: 'state',
                common: {
                    name: 'Dew point temperature',
                    type: 'number',
                    role: 'value.temperature.dewpoint',
                    read: true,
                    write: false,
                    unit: '°C',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.Humidity.AbsoluteHumidity`, {
                type: 'state',
                common: {
                    name: 'Absolute humidity in gram per kilogram air',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    unit: 'g/kg',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.Temperature.DewPoint`, {
                val: parseFloat(point.dp.toFixed(1)),
                ack: true,
            });
            await this.adapter.setStateAsync(`${aParent}.Humidity.AbsoluteHumidity`, {
                val: parseFloat(point.x.toFixed(3)),
                ack: true,
            });
        }

        if (aModule._id) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}._id`, {
                type: 'state',
                common: {
                    name: '_id',
                    type: 'string',
                    role: 'info.address',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}._id`, { val: aModule._id, ack: true });
        }

        if (aModule.last_status_store) {
            this.adapter.reportUploadTime && this.adapter.reportUploadTime('coach', aModule.last_status_store);
            const theDate = new Date(aModule.last_status_store * 1000);

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.LastUpdate`, {
                type: 'state',
                common: {
                    name: 'Last update',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.LastUpdate`, { val: theDate.toString(), ack: true });
        }

        if (aModule.place && aModule.place.city) {
            await this.handlePlace(aModule, aParent);
        }

        if (aModule.type) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.type`, {
                type: 'state',
                common: {
                    name: 'type',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.type`, { val: aModule.type, ack: true });
        }

        if (aModule.date_setup) {
            const theDate4 = new Date(aModule.date_setup * 1000);

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.date_setup`, {
                type: 'state',
                common: {
                    name: 'date setup',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.date_setup`, { val: theDate4.toString(), ack: true });
        }

        if (aModule.last_setup) {
            const theDate3 = new Date(aModule.last_setup * 1000);

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.last_setup`, {
                type: 'state',
                common: {
                    name: 'Last setup',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.last_setup`, { val: theDate3.toString(), ack: true });
        }

        if (aModule.last_upgrade) {
            const theDate2 = new Date(aModule.last_upgrade * 1000);

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.Last_fw_Upgrade`, {
                type: 'state',
                common: {
                    name: 'Last firmware upgrade',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.Last_fw_Upgrade`, { val: theDate2.toString(), ack: true });
        }

        await this.handleInfo(aModule, aParent);
    }

    /**
     * Writes the device status into the info channel, like for the weather station and the other devices.
     * Up to 4.1 reachable/firmware/wifi_status/wifi_status_num were directly in the device.
     * The old objects are deleted once, so no outdated values remain.
     *
     * @param aModule Home Coach from gethomecoachsdata
     * @param aParent object ID of the device
     */
    private async handleInfo(aModule: StationDevice, aParent: string): Promise<void> {
        if (!this.migrated.has(aParent)) {
            this.migrated.add(aParent);
            for (const name of OLD_STATUS_STATES) {
                const obj = await this.adapter.getObjectAsync(`${aParent}.${name}`);
                if (obj) {
                    await this.adapter.delObjectAsync(`${aParent}.${name}`);
                }
            }
        }

        const infoPath = `${aParent}.info`;
        await this.adapter.extendOrSetObjectNotExistsAsync(infoPath, {
            type: 'channel',
            common: { name: 'Device status' },
            native: {},
        });

        if (typeof aModule.reachable === 'boolean' && aModule._id) {
            const label = aModule.station_name || aModule.name || aModule._id;
            await deviceStatus.setReachable(
                this.adapter,
                `${infoPath}.reachable`,
                aModule._id,
                label,
                aModule.reachable,
            );
        }

        if (aModule.firmware !== undefined && aModule.firmware !== null) {
            await deviceStatus.writeState(
                this.adapter,
                `${infoPath}.firmware`,
                { name: 'Firmware', type: 'string', role: 'text' },
                String(aModule.firmware),
            );
        }

        if (typeof aModule.wifi_status === 'number') {
            await deviceStatus.writeState(
                this.adapter,
                `${infoPath}.wifi_strength`,
                { name: 'WiFi signal strength (lower is better)', type: 'number', role: 'value' },
                aModule.wifi_status,
            );
            await deviceStatus.writeState(
                this.adapter,
                `${infoPath}.wifi_status`,
                { name: 'WiFi status (good, average, bad)', type: 'string', role: 'text' },
                this.signalText(aModule.wifi_status),
            );
        }
    }

    /**
     * Converts a Netatmo signal value (lower is better) into a text.
     *
     * @param value signal value
     * @returns good, average or bad
     */
    private signalText(value: number): string {
        if (value > 85) {
            return 'bad';
        }
        return value > 70 ? 'average' : 'good';
    }

    private async handleTemperature(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.Temperature';
        if (!aModule.dashboard_data) {
            return;
        }

        if (aModule.dashboard_data.Temperature !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'channel',
                common: {
                    name: 'Temperature',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.Temperature`, {
                type: 'state',
                common: {
                    name: 'Temperature',
                    type: 'number',
                    role: 'value.temperature',
                    read: true,
                    write: false,
                    unit: '°C',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.Temperature`, {
                val: aModule.dashboard_data.Temperature,
                ack: true,
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.TemperatureAbsoluteMin`, {
                type: 'state',
                common: {
                    name: 'Absolute temperature minimum',
                    type: 'number',
                    role: 'value.temperature.min',
                    read: true,
                    write: false,
                    unit: '°C',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.TemperatureAbsoluteMax`, {
                type: 'state',
                common: {
                    name: 'Absolute temperature maximum',
                    type: 'number',
                    role: 'value.temperature.max',
                    read: true,
                    write: false,
                    unit: '°C',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.TemperatureAbsoluteMinDate`, {
                type: 'state',
                common: {
                    name: 'Absolute temperature minimum date',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.TemperatureAbsoluteMaxDate`, {
                type: 'state',
                common: {
                    name: 'Absolute temperature maximum date',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await deviceStatus.updateRecord(
                this.adapter,
                `${aParent}.TemperatureAbsoluteMin`,
                aModule.dashboard_data.Temperature,
                'min',
            );

            await deviceStatus.updateRecord(
                this.adapter,
                `${aParent}.TemperatureAbsoluteMax`,
                aModule.dashboard_data.Temperature,
                'max',
            );
        }

        if (aModule.dashboard_data.min_temp !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.TemperatureMin`, {
                type: 'state',
                common: {
                    name: 'Temperature minimum',
                    type: 'number',
                    role: 'value.temperature.min',
                    read: true,
                    write: false,
                    unit: '°C',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.TemperatureMin`, {
                val: aModule.dashboard_data.min_temp,
                ack: true,
            });
        }

        if (aModule.dashboard_data.date_min_temp !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.TemperatureMinDate`, {
                type: 'state',
                common: {
                    name: 'Temperature minimum date',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.TemperatureMinDate`, {
                val: new Date(aModule.dashboard_data.date_min_temp * 1000).toString(),
                ack: true,
            });
        }

        if (aModule.dashboard_data.max_temp !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.TemperatureMax`, {
                type: 'state',
                common: {
                    name: 'Temperature maximum',
                    type: 'number',
                    role: 'value.temperature.max',
                    read: true,
                    write: false,
                    unit: '°C',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.TemperatureMax`, {
                val: aModule.dashboard_data.max_temp,
                ack: true,
            });
        }

        if (aModule.dashboard_data.date_max_temp !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.TemperatureMaxDate`, {
                type: 'state',
                common: {
                    name: 'Temperature maximum date',
                    type: 'string',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.TemperatureMaxDate`, {
                val: new Date(aModule.dashboard_data.date_max_temp * 1000).toString(),
                ack: true,
            });
        }

        if (aModule.dashboard_data.temp_trend !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.TemperatureTrend`, {
                type: 'state',
                common: {
                    name: 'Temperature trend',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.TemperatureTrend`, {
                val: aModule.dashboard_data.temp_trend,
                ack: true,
            });
        }
    }

    private async handleCO2(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.CO2';

        if (!aModule.dashboard_data) {
            return;
        }

        if (aModule.dashboard_data.CO2 !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'channel',
                common: {
                    name: 'CO2',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.CO2`, {
                type: 'state',
                common: {
                    name: 'CO2',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    unit: 'ppm',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.CO2`, { val: aModule.dashboard_data.CO2, ack: true });
        }

        if (aModule.co2_calibrating !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.Calibrating`, {
                type: 'state',
                common: {
                    name: 'Calibrating',
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.Calibrating`, { val: aModule.co2_calibrating, ack: true });
        }
    }

    private async handleHumidity(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.Humidity';

        if (!aModule.dashboard_data) {
            return;
        }

        if (aModule.dashboard_data.Humidity !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'channel',
                common: {
                    name: 'Humidity',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.Humidity`, {
                type: 'state',
                common: {
                    name: 'Humidity',
                    type: 'number',
                    role: 'value.humidity',
                    read: true,
                    write: false,
                    unit: '%',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.Humidity`, {
                val: aModule.dashboard_data.Humidity,
                ack: true,
            });
        }
    }

    private async handleNoise(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.Noise';

        if (!aModule.dashboard_data) {
            return;
        }

        if (aModule.dashboard_data.Noise !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'channel',
                common: {
                    name: 'Noise',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.Noise`, {
                type: 'state',
                common: {
                    name: 'Noise',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    unit: 'dB',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.Noise`, { val: aModule.dashboard_data.Noise, ack: true });
        }
    }

    private async handleHealthIdx(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.HealthIdx';

        if (!aModule.dashboard_data) {
            return;
        }

        if (aModule.dashboard_data.health_idx !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'channel',
                common: {
                    name: 'Health index',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.HealthIdx`, {
                type: 'state',
                common: {
                    name: 'Health Index',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.HealthIdx`, {
                val: aModule.dashboard_data.health_idx,
                ack: true,
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.HealthIdxString`, {
                type: 'state',
                common: {
                    name: 'Health Index (String)',
                    type: 'string',
                    states: {
                        '0 = Healthy': '0 = Healthy',
                        '1 = Fine': '1 = Fine',
                        '2 = Fair': '2 = Fair',
                        '3 = Poor': '3 = Poor',
                        '4 = Unhealthy': '4 = Unhealthy',
                        'unknown IDX': 'unknown IDX',
                    },
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            let health_status = 'unknown';
            switch (aModule.dashboard_data.health_idx) {
                case 0:
                    health_status = '0 = Healthy';
                    break;
                case 1:
                    health_status = '1 = Fine';
                    break;
                case 2:
                    health_status = '2 = Fair';
                    break;
                case 3:
                    health_status = '3 = Poor';
                    break;
                case 4:
                    health_status = '4 = Unhealthy';
                    break;
                default:
                    health_status = 'unknown IDX';
                    break;
            }

            await this.adapter.setStateAsync(`${aParent}.HealthIdxString`, { val: health_status, ack: true });
        }
    }

    private async handlePlace(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.Place';

        if (!aModule.place) {
            return;
        }

        if (aModule.place.city !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'channel',
                common: {
                    name: 'Place',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.city`, {
                type: 'state',
                common: {
                    name: 'city',
                    type: 'string',
                    role: 'location',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.city`, { val: aModule.place.city, ack: true });
        }
        if (aModule.place.country !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.country`, {
                type: 'state',
                common: {
                    name: 'country',
                    type: 'string',
                    role: 'location',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.country`, { val: aModule.place.country, ack: true });
        }
        if (aModule.place.timezone !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.timezone`, {
                type: 'state',
                common: {
                    name: 'timezone',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.timezone`, { val: aModule.place.timezone, ack: true });
        }
        if (aModule.place.location !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.location`, {
                type: 'state',
                common: {
                    name: 'location',
                    type: 'string',
                    role: 'value.gps',
                    read: true,
                    write: false,
                },
            });
            await this.adapter.setStateAsync(`${aParent}.location`, {
                val: `${aModule.place.location[0]};${aModule.place.location[1]}`,
                ack: true,
            });
        }
    }

    private async handlePressure(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.Pressure';

        if (!aModule.dashboard_data) {
            return;
        }

        if (aModule.dashboard_data.Pressure !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'channel',
                common: {
                    name: 'Pressure',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.Pressure`, {
                type: 'state',
                common: {
                    name: 'Pressure',
                    type: 'number',
                    role: 'value.pressure',
                    read: true,
                    write: false,
                    unit: 'mbar',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.Pressure`, {
                val: aModule.dashboard_data.Pressure,
                ack: true,
            });
        }

        if (aModule.dashboard_data.AbsolutePressure !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.AbsolutePressure`, {
                type: 'state',
                common: {
                    name: 'Absolute pressure',
                    type: 'number',
                    role: 'value.pressure',
                    read: true,
                    write: false,
                    unit: 'mbar',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.AbsolutePressure`, {
                val: aModule.dashboard_data.AbsolutePressure,
                ack: true,
            });
        }

        if (aModule.dashboard_data.pressure_trend !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.PressureTrend`, {
                type: 'state',
                common: {
                    name: 'Pressure trend',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.PressureTrend`, {
                val: aModule.dashboard_data.pressure_trend,
                ack: true,
            });
        }
    }
}
