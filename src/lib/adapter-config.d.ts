// Augments the global ioBroker namespace with the configuration of this adapter (io-package.json native)
export {};

declare global {
    namespace ioBroker {
        interface AdapterConfig {
            netatmoWeather: boolean;
            netatmoWelcome: boolean;
            netatmoCoach: boolean;
            netatmoSmokedetector: boolean;
            netatmoCOSensor: boolean;
            netatmoDoorBell: boolean;
            netatmoBubendorff: boolean;
            /** minutes after which unknown persons and old events are removed */
            cleanup_interval: number | string;
            event_time: number;
            unknown_person_time: number;
            location_elevation: number | string;
            /** undefined until the migration of 4.1.0 ran once */
            location_elevation_manual?: boolean | null;
            /** individual client ID of an own Netatmo app */
            id: string;
            /** individual client secret (encryptedNative) */
            secret: string;
            iotInstance: string;
            /** pictures kept per device and event type, 0 = off */
            picturesKeep: number | string | null;
        }
    }
}
