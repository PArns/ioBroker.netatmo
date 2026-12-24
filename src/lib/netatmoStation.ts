import type { NetatmoApi } from './netatmoLib';
import type { StationDevice } from './netatmoTypes';
import type { NetatmoAdapter } from './types';
import * as deviceStatus from './deviceStatus';
import { calcDewPoint } from './dewPoint';

/** States of the device status, before 4.0 directly in the device/module, now in the info channel */
const OLD_STATUS_STATES = ['Reachable', 'Firmware', 'WifiStatus', 'BatteryStatus', 'RfStatus'];

/** Weather station: getstationsdata, polled in the group 'weather' */
export class NetatmoStation {
    private readonly api: NetatmoApi;
    private readonly adapter: NetatmoAdapter;
    private finalized = false;
    /** Elevation used for the dew point of the current station (m) */
    private elevation = 0;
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

    /** Reads the data of all weather stations and writes the states */
    requestUpdateWeatherStation(): void {
        this.api
            .getStationsData()
            .then(
                async data => {
                    if (this.finalized) {
                        return;
                    }
                    this.api.reportResult('Weather station', null);
                    this.adapter.log.debug(`Get WeatherStation data: ${JSON.stringify(data)}`);
                    for (const aDevice of data) {
                        // Netatmo reports the elevation of the location; it is used for the dew point as long as no
                        // elevation is entered in the configuration.
                        this.elevation = this.adapter.getElevation(aDevice.place, aDevice.station_name);
                        await this.handleDevice(aDevice);
                    }
                },
                err => !this.finalized && this.api.reportResult('Weather station', err),
            )
            .catch(err => this.adapter.log.error(`Weather station: ${err.message}`));
    }

    private async handleDevice(aDevice: StationDevice, aParent?: string): Promise<void> {
        if (aDevice.home_id && !aParent) {
            const homeId = aDevice.home_id.replace(/:/g, '-'); // formatDeviceName(aDevice.station_name);
            aParent = homeId;
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'folder',
                common: {
                    name: aDevice.home_name || aDevice.home_id,
                },
                native: {
                    type: aDevice.type,
                    id: aDevice._id,
                },
            });
            await this.handleDevice(aDevice, aParent);
        } else {
            const deviceId = aDevice._id.replace(/:/g, '-'); // formatDeviceName(aDevice.module_name);
            const fullPath = aParent ? `${aParent}.${deviceId}` : deviceId;

            await this.adapter.extendOrSetObjectNotExistsAsync(fullPath, {
                type: aDevice.station_name ? 'device' : 'channel',
                common: {
                    name: aDevice.station_name || aDevice.module_name || aDevice._id,
                },
                native: {
                    type: aDevice.type,
                    id: aDevice._id,
                },
            });

            await this.handleModule(aDevice, fullPath);

            if (aDevice.modules) {
                for (const aModule of aDevice.modules) {
                    await this.handleDevice(aModule, fullPath);
                }
            }
        }
    }

    private async handleModule(aModule: StationDevice, aParent: string): Promise<void> {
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
                case 'Rain':
                    await this.handleRain(aModule, aParent);
                    break;
                case 'Wind':
                    await this.handleWind(aModule, aParent);
                    break;
                default:
                    this.adapter.log.info(`UNKNOWN DEVICE TYPE: ${aDeviceType} ${JSON.stringify(aModule)}`);
                    break;
            }
        }

        if (
            aModule.dashboard_data &&
            typeof aModule.dashboard_data.Temperature !== 'undefined' &&
            typeof aModule.dashboard_data.Humidity !== 'undefined'
        ) {
            const point = calcDewPoint(
                this.elevation,
                +aModule.dashboard_data.Temperature,
                +aModule.dashboard_data.Humidity,
            );

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperature.dewPoint`, {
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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.humidity.absoluteHumidity`, {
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

            await this.adapter.setStateAsync(`${aParent}.temperature.dewPoint`, {
                val: parseFloat(point.dp.toFixed(1)),
                ack: true,
            });
            await this.adapter.setStateAsync(`${aParent}.humidity.absoluteHumidity`, {
                val: parseFloat(point.x.toFixed(3)),
                ack: true,
            });
        }

        await this.handleStatus(aModule, aParent);

        if (aModule.last_status_store) {
            this.adapter.reportUploadTime && this.adapter.reportUploadTime('weather', aModule.last_status_store);
            const theDate = new Date(aModule.last_status_store * 1000);

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.lastUpdate`, {
                type: 'state',
                common: {
                    name: 'Last update',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.lastUpdate`, { val: theDate.getTime(), ack: true });
        } else if (aModule.last_seen) {
            const theDate = new Date(aModule.last_seen * 1000);

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.lastUpdate`, {
                type: 'state',
                common: {
                    name: 'Last update',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.lastUpdate`, { val: theDate.getTime(), ack: true });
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

    /**
     * Writes reachability, firmware, signal and battery of a station or module into its info channel,
     * like for the other Netatmo devices.
     * Up to 3.x Reachable/Firmware/WifiStatus/BatteryStatus/RfStatus were directly in the device.
     * The old objects are deleted once, so no outdated values remain.
     *
     * @param aModule station or module from getstationsdata
     * @param aParent object ID of the device/module
     */
    private async handleStatus(aModule: StationDevice, aParent: string): Promise<void> {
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

        // Reachability (unreachable modules deliver no dashboard_data, values would silently stay old)
        if (typeof aModule.reachable === 'boolean' && aModule._id) {
            const label = aModule.module_name || aModule.station_name || aModule._id;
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
                { name: 'Firmware', type: 'string', role: 'info.firmware' },
                String(aModule.firmware),
            );
        }

        if (typeof aModule.wifi_status === 'number') {
            await deviceStatus.writeState(
                this.adapter,
                `${infoPath}.wifiStrength`,
                { name: 'WiFi signal strength (lower is better)', type: 'number', role: 'value' },
                aModule.wifi_status,
            );
            await deviceStatus.writeState(
                this.adapter,
                `${infoPath}.wifiStatus`,
                { name: 'WiFi status (good, average, bad)', type: 'string', role: 'text' },
                this.signalText(aModule.wifi_status),
            );
        }

        if (typeof aModule.rf_status === 'number') {
            await deviceStatus.writeState(
                this.adapter,
                `${infoPath}.rfStrength`,
                { name: 'Radio signal strength (lower is better)', type: 'number', role: 'value' },
                aModule.rf_status,
            );
            await deviceStatus.writeState(
                this.adapter,
                `${infoPath}.rfStatus`,
                { name: 'Radio status (good, average, bad)', type: 'string', role: 'text' },
                this.signalText(aModule.rf_status),
            );
        }

        if (typeof aModule.battery_percent === 'number') {
            await deviceStatus.writeState(
                this.adapter,
                `${infoPath}.battery`,
                { name: 'Battery', type: 'number', role: 'value.battery', unit: '%' },
                aModule.battery_percent,
            );
        }

        if (typeof aModule.battery_vp === 'number') {
            await deviceStatus.writeState(
                this.adapter,
                `${infoPath}.batteryLevel`,
                { name: 'Battery voltage', type: 'number', role: 'value.voltage', unit: 'mV' },
                aModule.battery_vp,
            );
        }
    }

    private async handleTemperature(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.temperature';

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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperature`, {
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

            await this.adapter.setStateAsync(`${aParent}.temperature`, {
                val: aModule.dashboard_data.Temperature,
                ack: true,
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperatureAbsoluteMin`, {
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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperatureAbsoluteMax`, {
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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperatureAbsoluteMinDate`, {
                type: 'state',
                common: {
                    name: 'Absolute temperature minimum date',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperatureAbsoluteMaxDate`, {
                type: 'state',
                common: {
                    name: 'Absolute temperature maximum date',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await deviceStatus.updateRecord(
                this.adapter,
                `${aParent}.temperatureAbsoluteMin`,
                aModule.dashboard_data.Temperature,
                'min',
            );

            await deviceStatus.updateRecord(
                this.adapter,
                `${aParent}.temperatureAbsoluteMax`,
                aModule.dashboard_data.Temperature,
                'max',
            );
        }

        if (aModule.dashboard_data.min_temp !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperatureMin`, {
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

            await this.adapter.setStateAsync(`${aParent}.temperatureMin`, {
                val: aModule.dashboard_data.min_temp,
                ack: true,
            });
        }

        if (aModule.dashboard_data.date_min_temp !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperatureMinDate`, {
                type: 'state',
                common: {
                    name: 'Temperature minimum date',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.temperatureMinDate`, {
                val: aModule.dashboard_data.date_min_temp * 1000,
                ack: true,
            });
        }

        if (aModule.dashboard_data.max_temp !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperatureMax`, {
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

            await this.adapter.setStateAsync(`${aParent}.temperatureMax`, {
                val: aModule.dashboard_data.max_temp,
                ack: true,
            });
        }

        if (aModule.dashboard_data.date_max_temp !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperatureMaxDate`, {
                type: 'state',
                common: {
                    name: 'Temperature maximum date',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.temperatureMaxDate`, {
                val: aModule.dashboard_data.date_max_temp * 1000,
                ack: true,
            });
        }

        if (aModule.dashboard_data.temp_trend !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.temperatureTrend`, {
                type: 'state',
                common: {
                    name: 'Temperature trend',
                    type: 'string',
                    role: 'text',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.temperatureTrend`, {
                val: aModule.dashboard_data.temp_trend,
                ack: true,
            });
        }
    }

    private async handleCO2(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.co2';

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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.co2`, {
                type: 'state',
                common: {
                    name: 'CO2',
                    type: 'number',
                    role: 'value.co2',
                    read: true,
                    write: false,
                    unit: 'ppm',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.co2`, { val: aModule.dashboard_data.CO2, ack: true });
        }

        if (aModule.co2_calibrating !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.calibrating`, {
                type: 'state',
                common: {
                    name: 'Calibrating',
                    type: 'boolean',
                    role: 'indicator',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.calibrating`, { val: aModule.co2_calibrating, ack: true });
        }
    }

    private async handleHumidity(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.humidity';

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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.humidity`, {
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

            await this.adapter.setStateAsync(`${aParent}.humidity`, {
                val: aModule.dashboard_data.Humidity,
                ack: true,
            });
        }
    }

    private async handleNoise(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.noise';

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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.noise`, {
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

            await this.adapter.setStateAsync(`${aParent}.noise`, { val: aModule.dashboard_data.Noise, ack: true });
        }
    }

    private async handlePressure(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.pressure';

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

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.pressure`, {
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

            await this.adapter.setStateAsync(`${aParent}.pressure`, {
                val: aModule.dashboard_data.Pressure,
                ack: true,
            });
        }

        if (aModule.dashboard_data.AbsolutePressure !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.absolutePressure`, {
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

            await this.adapter.setStateAsync(`${aParent}.absolutePressure`, {
                val: aModule.dashboard_data.AbsolutePressure,
                ack: true,
            });
        }

        if (aModule.dashboard_data.pressure_trend !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.pressureTrend`, {
                type: 'state',
                common: {
                    name: 'Pressure trend',
                    type: 'string',
                    role: 'value.pressure.tendency',
                    read: true,
                    write: false,
                },
            });

            await this.adapter.setStateAsync(`${aParent}.pressureTrend`, {
                val: aModule.dashboard_data.pressure_trend,
                ack: true,
            });
        }
    }

    private async handleRain(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.rain';

        if (!aModule.dashboard_data) {
            return;
        }

        if (aModule.dashboard_data.Rain !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'channel',
                common: {
                    name: 'Rain',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.rain`, {
                type: 'state',
                common: {
                    name: 'Rain',
                    type: 'number',
                    // last measurement, not the sum of the day
                    role: 'value',
                    read: true,
                    write: false,
                    unit: 'mm',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.rain`, { val: aModule.dashboard_data.Rain, ack: true });
        }

        if (aModule.dashboard_data.sum_rain_1 !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.sumRain1`, {
                type: 'state',
                common: {
                    name: 'Rain in the last hour',
                    type: 'number',
                    role: 'value.rain.hour',
                    read: true,
                    write: false,
                    unit: 'mm',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.sumRain1`, {
                val: aModule.dashboard_data.sum_rain_1,
                ack: true,
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.sumRain1Max`, {
                type: 'state',
                common: {
                    name: 'Absolute rain in 1 hour maximum',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    unit: 'mm',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.sumRain1MaxDate`, {
                type: 'state',
                common: {
                    name: 'Absolute rain in 1 hour maximum date',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await deviceStatus.updateRecord(
                this.adapter,
                `${aParent}.sumRain1Max`,
                aModule.dashboard_data.sum_rain_1,
                'max',
            );
        }

        if (aModule.dashboard_data.sum_rain_24 !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.sumRain24`, {
                type: 'state',
                common: {
                    name: 'Rain in the last 24 hours',
                    type: 'number',
                    role: 'value.rain',
                    read: true,
                    write: false,
                    unit: 'mm',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.sumRain24`, {
                val: aModule.dashboard_data.sum_rain_24,
                ack: true,
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.sumRain24Max`, {
                type: 'state',
                common: {
                    name: 'Absolute rain in 24 hours maximum',
                    type: 'number',
                    role: 'value',
                    read: true,
                    write: false,
                    unit: 'mm',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.sumRain24MaxDate`, {
                type: 'state',
                common: {
                    name: 'Absolute rain in 24 hours maximum date',
                    type: 'number',
                    role: 'date',
                    read: true,
                    write: false,
                },
            });

            await deviceStatus.updateRecord(
                this.adapter,
                `${aParent}.sumRain24Max`,
                aModule.dashboard_data.sum_rain_24,
                'max',
            );
        }
    }

    private async handleWind(aModule: StationDevice, aParent: string): Promise<void> {
        aParent += '.wind';

        if (!aModule.dashboard_data) {
            return;
        }

        if (aModule.dashboard_data.WindStrength !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(aParent, {
                type: 'channel',
                common: {
                    name: 'Wind',
                },
            });

            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.windStrength`, {
                type: 'state',
                common: {
                    name: 'Wind strength',
                    type: 'number',
                    role: 'value.speed.wind',
                    read: true,
                    write: false,
                    unit: 'km/h',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.windStrength`, {
                val: aModule.dashboard_data.WindStrength,
                ack: true,
            });
        }

        if (aModule.dashboard_data.WindAngle !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.windAngle`, {
                type: 'state',
                common: {
                    name: 'Wind angle',
                    type: 'number',
                    role: 'value.direction.wind',
                    read: true,
                    write: false,
                    unit: '°',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.windAngle`, {
                val: aModule.dashboard_data.WindAngle,
                ack: true,
            });
        }

        if (aModule.dashboard_data.GustStrength !== undefined) {
            // the name was "Wind strength" up to 5.0.1 and stays for existing objects
            await this.adapter.extendOrSetObjectNotExistsAsync(
                `${aParent}.gustStrength`,
                {
                    type: 'state',
                    common: {
                        name: 'Gust strength',
                        type: 'number',
                        role: 'value.speed.wind.gust',
                        read: true,
                        write: false,
                        unit: 'km/h',
                    },
                },
                { preserve: { common: ['name'] } },
            );

            await this.adapter.setStateAsync(`${aParent}.gustStrength`, {
                val: aModule.dashboard_data.GustStrength,
                ack: true,
            });
        }

        if (aModule.dashboard_data.GustAngle !== undefined) {
            await this.adapter.extendOrSetObjectNotExistsAsync(`${aParent}.gustAngle`, {
                type: 'state',
                common: {
                    name: 'Gust angle',
                    type: 'number',
                    role: 'value.direction.wind',
                    read: true,
                    write: false,
                    unit: '°',
                },
            });

            await this.adapter.setStateAsync(`${aParent}.gustAngle`, {
                val: aModule.dashboard_data.GustAngle,
                ack: true,
            });
        }
    }
}
