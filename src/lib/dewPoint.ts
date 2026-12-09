/**
 * Dew point and absolute humidity (Magnus formula), same calculation as the former "dewpoint" package.
 *
 * @param elevation elevation of the station in meters (for the air pressure)
 * @param temperature temperature in °C
 * @param humidity relative humidity in %
 * @returns dp: dew point in °C, x: absolute humidity in g water per kg dry air
 */
export function calcDewPoint(elevation: number, temperature: number, humidity: number): { dp: number; x: number } {
    // air pressure in hPa at this elevation
    const pressure = 1013.25 * Math.pow(1.0 - (0.0065 / 288.15) * elevation, 5.255);
    const a = 6.112;
    const m = temperature < 0 ? 22.46 : 17.62;
    const tn = temperature < 0 ? 272.62 : 243.12;
    const saturation = a * Math.exp((m * temperature) / (tn + temperature));
    const vapor = (saturation * humidity) / 100.0;
    return {
        x: (621.98 * vapor) / (pressure - vapor),
        dp: (tn * Math.log(vapor / a)) / (m - Math.log(vapor / a)),
    };
}
