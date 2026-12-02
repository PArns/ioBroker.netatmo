![Logo](admin/netatmo.png)

# ioBroker.netatmo

[![NPM version](https://img.shields.io/npm/v/iobroker.netatmo.svg)](https://www.npmjs.com/package/iobroker.netatmo)
[![Downloads](https://img.shields.io/npm/dm/iobroker.netatmo.svg)](https://www.npmjs.com/package/iobroker.netatmo)
![Number of Installations](https://iobroker.live/badges/netatmo-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/netatmo-stable.svg)
[![Translation status](https://weblate.iobroker.net/widgets/adapters/-/netatmo/svg-badge.svg)](https://weblate.iobroker.net/engage/adapters/?utm_source=widget)

[![NPM](https://nodei.co/npm/iobroker.netatmo.png?downloads=true)](https://nodei.co/npm/iobroker.netatmo/)

**Tests:** ![Test and Release](https://github.com/PArns/ioBroker.netatmo/workflows/Test%20and%20Release/badge.svg)

**This adapter uses Sentry libraries to automatically report exceptions and code errors to the developers.** For more details and for information how to disable the error reporting see [Sentry-Plugin Documentation](https://github.com/ioBroker/plugin-sentry#plugin-sentry)!

## What does this adapter do?

The adapter brings your Netatmo devices into ioBroker. You see their values (e.g. temperature, rain, doorbell ring) as states and can use them in scripts and visualizations. Some devices can also be controlled (e.g. camera on/off, roller shutters).

| Product | What you get | Own access data needed? |
|---|---|---|
| Weather station with its modules (outdoor, rain, wind, indoor) | measurements, min/max, trends, battery | no |
| Healthy Home Coach | air quality, CO2, humidity, noise | no |
| Cameras (Welcome, Presence) and door/window sensors | status, events, persons at home, camera on/off, live stream | recommended (live stream only with) |
| iDiamant / Bubendorff roller shutters | position, open/close/stop | no |
| Smart Video Doorbell | ring, calls, events | yes |
| Smart Smoke Alarm, Smart Carbon Monoxide Alarm | status, alarms | yes |

Thermostats and valves (Netatmo Energy) are not part of this adapter.

## What you need

* A Netatmo account with your devices.
* Recommended: **own access data** for the Netatmo interface (free, takes about 2 minutes, see step 2 below). Netatmo calls this an "app", but it is not the Netatmo app on your phone or tablet. Without own access data, the adapter uses access data shared by all ioBroker users: cameras and roller shutters are then updated only every 20 minutes; doorbell, smoke and CO alarms and the camera live stream need own access data.
* Only for instant messages from cameras, doorbell, smoke and CO alarm: the ioBroker [iot adapter](https://github.com/ioBroker/ioBroker.iot) with an ioBroker Pro account (Assistant or Remote license). Without it, these devices are still updated, just every few minutes instead of immediately.

## Setup in 3 steps

Open the settings of the adapter instance.

1. **Choose your products** in the tab "Devices & login".
2. **Own access data** (recommended):
   * Click "Create Netatmo app" and log in with your Netatmo account. This creates free access data on the Netatmo developer site https://dev.netatmo.com, nothing is installed on your phone.
   * Fill in the form (e.g. name "ioBroker" and a short description) and save.
   * Copy the "client ID" and "client secret" of the new app into the two fields of the adapter settings.
3. **Log in**: click "Log in with Netatmo", log in and allow access. The adapter saves the login and restarts. If no window opens, allow popups for the ioBroker admin page.

Repeat step 3 whenever you change the products or the access data, otherwise some data may be missing.

If you use cameras, doorbell or alarms and have the iot adapter: select your iot instance in the tab "Realtime events".

In the tab "Advanced" you see how many requests the adapter sent to Netatmo in the last hour and how often it currently updates your devices, see [How often is data updated?](#how-often-is-data-updated). The elevation for the dew point calculation is taken from Netatmo and shown there; tick "Enter elevation manually" only if it is wrong.

## Using the data

You find all data in the objects tab under `netatmo.0`, sorted by home and device.

* `netatmo.0.info.connection` shows whether the connection to Netatmo works.
* Each device shows its status in the folder `info`, see [Device status](#device-status).
* **Doorbell:** `ring` becomes `true` when somebody rings (also when nobody answers) and goes back to `false` after 60 seconds. `incoming_call`, `missed_call` and `accepted_call` show time and snapshot picture of the last call. Netatmo sends these messages with a delay of a few seconds up to about 2 minutes, and it does not always report an answered call.
* **Cameras:** each known person has `atHome` (`true` when at home) and `last_seen`; when a camera sees a known person, `atHome` changes immediately (with the iot adapter). The last event of each camera is in `LastEventData.<camera>`: `type` 1 = human, 2 = animal, 3 = vehicle, 4 = big movement and 5 = small movement of a door/window sensor, 6 = door/window opened, 7 = siren.
* **Smoke and CO alarm:** the latest alarms are also taken over with every update, so they show up without the iot adapter too, just a few minutes later.
* **Roller shutters:** set `targetPosition` (0–100 %, `-1` = stop, `-2` = jalousie mode for shutters with tiltable slats) or use the buttons `open`, `close` and `stop`. Netatmo does not report position changes made with the remote or the Netatmo app immediately; they show up with the next update.

### How often is data updated?

From March 1, 2027, Netatmo allows only 100 requests per user and hour (before: 500). The adapter therefore plans the updates itself, there is nothing to set:

| Devices | How often |
|---|---|
| Weather station, Home Coach | every 10 minutes (Netatmo does not provide new values more often) |
| Cameras, doorbell, smoke/CO alarms, shutters | as often as the remaining requests allow: at most every 5 minutes with own access data; without own access data cameras and shutters every 20 minutes |

The adapter counts every request, including switching (e.g. shutters, camera monitoring), logins and restarts, and uses at most 85 of the 100 requests per hour. When you switch a lot, it automatically updates less often (at the latest every 30 or 60 minutes) and faster again afterwards. If Netatmo still reports the limit (e.g. because other programs use the same Netatmo account), the adapter uses fewer requests for the next 24 hours.

Doorbell rings, persons and alarms are not affected when you use the iot adapter: they arrive immediately as realtime events.

The current values are in the states `info.requests.lastHour` (requests in the last hour), `info.requests.limit` (at most used by the adapter) and `info.requests.plan` (current update intervals).

### Device status

Each device has a folder `info` with the values Netatmo provides for this device type:

| State | Meaning |
|---|---|
| `info.reachable` | `false` when the device cannot be reached, e.g. without WiFi or radio connection |
| `info.error` | error reported by Netatmo (cameras, doorbell, alarms, shutters), empty if ok |
| `info.wifi_strength`, `info.rf_strength` | signal strength (lower is better) |
| `info.wifi_status`, `info.rf_status` | signal as text: `good`, `average` or `bad` (weather station, Home Coach) |
| `info.battery`, `info.battery_level`, `info.battery_state` | battery in %, voltage in mV, battery state |
| `info.firmware` | firmware version |

A device going offline or coming back is also written to the log.

### Mark persons as away or home (cameras)

For example for an alarm system, in a script:

```javascript
// all persons of all homes away
sendTo('netatmo.0', 'setAway');
// all persons of one home away
sendTo('netatmo.0', 'setAway', { homeId: '1234567890abcdefg' });
// only certain persons away
sendTo('netatmo.0', 'setAway', { homeId: '1234567890abcdefg', personsId: ['123123123123123'] });
// same parameters to mark persons as home
sendTo('netatmo.0', 'setHome', { homeId: '1234567890abcdefg' });
```

The `homeId` is the name of the top folder of your home in the objects tab, the person IDs are in the folder of the known persons.

## Changelog
<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**
* (@Schimi1983) The client secret is stored encrypted; an existing secret is encrypted automatically at the first start. Username and password of the old login (switched off by Netatmo in 2022) are removed from the configuration
* (@Schimi1983) Requests to Netatmo use the fetch built into Node.js instead of the deprecated package `request`, with a timeout of 60 seconds
* (@Schimi1983) Timers via the adapter (cleared automatically when the adapter stops)
* (@Schimi1983) Maintenance: package-lock.json committed, translations in the short format (`admin/i18n/<lang>.json`), tsconfig.json, VS Code settings, `@types/node`, release-script plugin manual-review, Dependabot with random schedule; macOS tests only with Node.js 24 (GitHub often cancels macOS jobs, which skipped the deploy)

### 4.2.1 (2026-12-02)
* (@Schimi1983) README and configuration: "access data" used consistently, cameras (persons at home, event types) described

### 4.2.0 (2026-12-02)
* (@Schimi1983) Configuration and README: which devices need own access data is described correctly (doorbell, smoke and CO alarm, camera live stream)
* (@Schimi1983) chai and mocha removed from devDependencies (included in `@iobroker/testing`)

### 4.1.0 (2026-12-02)
* (@Schimi1983) Home Coach: device status also in the folder `info` (`info.reachable`, `info.firmware`, `info.wifi_strength`, `info.wifi_status`) like for the other devices
* (@Schimi1983, @henesseye) Cameras: `atHome` and `out_of_sight` of known persons are updated again (values from homestatus were not used) and set immediately when the camera sees a known person
* (@Schimi1983, @henesseye) Cameras: events of door/window tags (`tag_big_move`, `tag_small_move`, `tag_open`, type 4–6) and of the siren (`home_alarm`, type 7) are written to `LastEventData` of the camera (#255)
* (@Schimi1983) Maintenance: ESLint 9 with the ioBroker configuration, code formatted with prettier and checked in the CI (#216); `node:` prefix for Node.js modules; mocha 12, dev-server 0.8, CodeQL actions v4
* (@Schimi1983) Removed unused variables and code; a camera event variable was created as a global variable
* (@Schimi1983) Configuration and README: "own Netatmo app" renamed to "own access data" to avoid confusion with the Netatmo app on phones and tablets
* (@Schimi1983) State roles: smoke alarm `smoke.active` is `sensor.alarm.fire`, CO alarm `co_detected.active` is `sensor.alarm`, gust angle is `value.direction.wind`

### 4.0.0 (2026-12-02)
* (@Schimi1983) Maintenance: Node.js 22 or newer is required, js-controller 6.0.11 and admin 7.6.20 as minimum; dependencies updated; tests run with Node.js 22, 24 and 26 via the ioBroker testing actions
* (@Schimi1983) README and configuration page simplified for easier setup (step-by-step guide, plain language)
* (@Schimi1983) Removed outdated admin/words.js and the deprecated common.title
* (@Schimi1983) **Breaking:** status values of weather station and Home Coach moved into the `info` folder of each device like for all other devices (`info.reachable`, `info.firmware`, `info.wifi_status`/`wifi_strength`, `info.rf_status`/`rf_strength`, `info.battery`, new `info.battery_level`); the old states are deleted: weather station `Reachable`, `Firmware`, `WifiStatus`, `RfStatus`, `BatteryStatus`, Home Coach `reachable`, `firmware`, `wifi_status`, `wifi_status_num` (Home Coach since 4.2.0)
* (@Schimi1983) Fewer requests to Netatmo (Netatmo allows only 100 requests per user and hour from March 2027): cameras, doorbell, smoke/CO alarms and shutters share one request per update, the home structure is read only every 3 hours (or when Netatmo reports a change), homes without devices are skipped; minimum update interval with an own app is now 5 minutes; weather station and Home Coach are checked at most every 10 minutes
* (@Schimi1983) When Netatmo reports that the request limit is reached, requests are paused (as long as Netatmo says, at most 1 hour) and resume automatically
* (@Schimi1983) A single failed request (Netatmo often answers "Service temporarily unavailable" once) is only logged as debug; a warning follows from the second failed request in a row
* (@Schimi1983) Doorbell: `ring` is set also when nobody answers, with the first message Netatmo sends for the call (start of the video call, `incoming_call` or `missed_call`); late messages of the same call no longer set `ring` again
* (@Schimi1983) State roles: absolute humidity `value`, absolute pressure `value.pressure`; name of the absolute minimum temperature date corrected
* (@Schimi1983) Smoke and CO alarm: events are also taken over from the regular update, so the event states are filled without iot instance too (#190); old alarms from the update are not shown as active
* (@Schimi1983) **Breaking:** the update interval is no longer set in the configuration. The adapter plans the updates itself from the Netatmo limit of 100 requests per hour (from March 2027): weather station and Home Coach every 10 minutes, cameras/doorbell/alarms/shutters as often as the remaining requests allow (at least 5 minutes with own app, 20 minutes with the shared app); switching, logins and restarts are counted, the plan adapts automatically. New states `info.requests.*` and display in the configuration
* (@Schimi1983) Elevation for the dew point is taken from Netatmo; it can still be entered manually (an elevation entered before is kept)
* (@Schimi1983) Roller shutters: `targetPosition` accepts -2 (jalousie mode) and -1 (stop) again when Netatmo reports a position step of 100; positions 0–100 are rounded to the step of the shutter (#281)

### 3.2.0 (2026-11-04)
* (@Schimi1983) Fixed adapter crash when changing a state (e.g. camera monitoring) while the access token had expired
* (@Schimi1983) Token refresh: an invalid refresh token is now reported (re-authentication required) instead of silently starting without data; no endless refresh loop; only one refresh at a time (Netatmo rotates refresh tokens)
* (@Schimi1983) Access and refresh tokens and the client secret are no longer written to the log
* (@Schimi1983) Update intervals are validated also with own client ID (empty value led to polling every millisecond)
* (@Schimi1983) A failing event request no longer discards the home and device status of the update cycle
* (@Schimi1983) Device status for all devices: reachable, error, signal strength, battery and firmware; offline/online is logged; new state info.connection
* (@Schimi1983) Temporary Netatmo outages (5xx, timeouts, "Service temporarily unavailable") are logged as warning and only as error after 3 failed requests in a row; recovery is logged; no more duplicate log entries per error
* (@Schimi1983) Realtime events keep working after re-authentication
* (@Schimi1983) Doorbell: "ring" is reset automatically 60 seconds after the call (Netatmo does not reliably send accepted_call), immediately on accepted_call/missed_call, and on adapter start
* (@Schimi1983) README reworked according to the ioBroker guidelines, older changelog entries moved to CHANGELOG_OLD.md
* (@Schimi1983) Reworked configuration page: tabs, responsive layout, info boxes, units and input validation, translations for all languages; requires admin >= 7.6.19
* (@Schimi1983) Help text for event retention corrected (hours instead of minutes); default update interval 10 minutes
* (@Schimi1983) State roles corrected according to the ioBroker state roles (e.g. `date` instead of the non-existing `value.date`, `text` for texts instead of the generic `state`, `level`/`value.blind` for roller shutters); only roles changed, IDs, types and values stay the same
* (@Apollon77) Removed the usage of a deprecated API from Netatmo which was used to enrich person data
* (@Apollon77) Added product type NACamDoorTag
* (@Apollon77) Allows value -2 for target position of Bubendorff roller shutters to put a Bubendorff shutter with jalousieable slats in jalousie mode

## License

The MIT License (MIT)

Copyright (c) 2016-2026 Patrick Arns <iobroker@patrick-arns.de>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
