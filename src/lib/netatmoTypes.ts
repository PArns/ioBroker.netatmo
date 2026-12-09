/**
 * Data structures of the Netatmo API as far as the adapter uses them.
 * Netatmo sends more fields; they are kept in the objects but not typed.
 */

/** Module of a home from homesdata, merged with homestatus */
export interface HomeModule {
    id: string;
    type: string;
    name?: string;
    /** ID of the gateway the module is connected to */
    bridge?: string;
    /** true if homestatus data was merged for this module (see deviceStatus) */
    statusReceived?: boolean;
    /** error text from homestatus "errors" */
    errorStatus?: string;
    reachable?: boolean;
    [key: string]: any;
}

/** Person of a home from homesdata, merged with homestatus */
export interface HomePerson {
    id: string;
    pseudo?: string;
    out_of_sight?: boolean;
    last_seen?: number;
    face?: { id?: string; key?: string; url?: string; version?: number };
    [key: string]: any;
}

/** Event of a home from getevents */
export interface HomeEvent {
    id: string;
    type: string;
    time: number;
    module_id: string;
    sub_type?: number;
    [key: string]: any;
}

/** Snapshot or vignette of a camera event */
export interface EventPicture {
    id?: string;
    key?: string;
    url?: string;
    version?: number;
    [key: string]: any;
}

/** Home from homesdata, merged with homestatus and getevents */
export interface Home {
    id: string;
    name?: string;
    modules?: HomeModule[];
    persons?: HomePerson[];
    events?: HomeEvent[];
    rooms?: { id: string; name?: string }[];
    place?: { altitude?: number; city?: string; country?: string; timezone?: string };
    [key: string]: any;
}

/** Result of homesdata / homedataExtended */
export interface HomesData {
    homes?: Home[];
    [key: string]: any;
}

/** Result of homestatus */
export interface HomeStatus {
    home?: {
        id: string;
        modules?: HomeModule[];
        persons?: HomePerson[];
    };
    errors?: { id: string; code: number }[];
}

/** Result of getevents */
export interface HomeEvents {
    home?: {
        id: string;
        events?: HomeEvent[];
    };
}

/** Measured values of a weather station or Home Coach module */
export interface DashboardData {
    time_utc?: number;
    Temperature?: number;
    min_temp?: number;
    max_temp?: number;
    date_min_temp?: number;
    date_max_temp?: number;
    temp_trend?: string;
    CO2?: number;
    Humidity?: number;
    Noise?: number;
    Pressure?: number;
    AbsolutePressure?: number;
    pressure_trend?: string;
    Rain?: number;
    sum_rain_1?: number;
    sum_rain_24?: number;
    WindStrength?: number;
    WindAngle?: number;
    GustStrength?: number;
    GustAngle?: number;
    health_idx?: number;
    [key: string]: any;
}

/** Weather station or Home Coach (getstationsdata / gethomecoachsdata), also used for their modules */
export interface StationDevice {
    _id: string;
    type?: string;
    station_name?: string;
    module_name?: string;
    home_id?: string;
    home_name?: string;
    data_type: string[];
    dashboard_data?: DashboardData;
    modules?: StationDevice[];
    place?: { altitude?: number; city?: string; country?: string; timezone?: string; location?: number[] };
    reachable?: boolean;
    firmware?: number | string;
    wifi_status?: number;
    rf_status?: number;
    battery_percent?: number;
    battery_vp?: number;
    co2_calibrating?: boolean;
    last_status_store?: number;
    last_seen?: number;
    [key: string]: any;
}

/** Realtime event from the webhook (via iot instance) */
export interface WebhookAlert {
    push_type?: string;
    event_type?: string;
    event_id?: string;
    device_id?: string;
    module_id?: string;
    camera_id?: string;
    home_id?: string;
    home_name?: string;
    sub_type?: number;
    snapshot_url?: string;
    vignette_url?: string;
    message?: string;
    persons?: { id: string; face_id?: string; face_url?: string; is_known?: boolean }[];
    [key: string]: any;
}
