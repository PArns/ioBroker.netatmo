# Older changes
## 4.4.1 (2026-12-03)
* (@Schimi1983) README: test badge shows the master branch, translation badge removed (the adapter is not translated on Weblate)
* (@Schimi1983) README: picture links of doorbell and cameras are only valid for a few hours
* (@Schimi1983) The adapter no longer runs in compact mode: the start in compact mode failed, the instance ran twice and restarted about every 30 seconds with a new login each time (#313)
* (@Schimi1983) Tests run on macOS again (Node.js 24), a failing test no longer cancels the others

## 4.4.0 (2026-12-02)
* (@Schimi1983) Weather station and Home Coach: the update is timed about one minute after the device has sent new values to Netatmo. Before, the values could be up to 10 minutes old when they were fetched; the number of requests stays the same
* (@Schimi1983) `info.requests.limit` was shown with the quality "initial value" (orange in the objects tab) when the limit equals the default of 85

## 4.3.1 (2026-12-02)
* (@Schimi1983) Netatmo library uses only the timers of the adapter; README links the older changelog

## 4.3.0 (2026-12-02)
* (@Schimi1983) The client secret is stored encrypted; an existing secret is encrypted automatically at the first start. Username and password of the old login (switched off by Netatmo in 2022) are removed from the configuration
* (@Schimi1983) Requests to Netatmo use the fetch built into Node.js instead of the deprecated package `request`, with a timeout of 60 seconds
* (@Schimi1983) Timers via the adapter (cleared automatically when the adapter stops)
* (@Schimi1983) Maintenance: package-lock.json committed, translations in the short format (`admin/i18n/<lang>.json`), tsconfig.json, VS Code settings, `@types/node`, release-script plugin manual-review, Dependabot with random schedule; macOS tests only with Node.js 24 (GitHub often cancels macOS jobs, which skipped the deploy)

## 4.2.1 (2026-12-02)
* (@Schimi1983) README and configuration: "access data" used consistently, cameras (persons at home, event types) described

## 4.2.0 (2026-12-02)
* (@Schimi1983) Configuration and README: which devices need own access data is described correctly (doorbell, smoke and CO alarm, camera live stream)
* (@Schimi1983) chai and mocha removed from devDependencies (included in `@iobroker/testing`)

## 4.1.0 (2026-12-02)
* (@Schimi1983) Home Coach: device status also in the folder `info` (`info.reachable`, `info.firmware`, `info.wifi_strength`, `info.wifi_status`) like for the other devices
* (@Schimi1983, @henesseye) Cameras: `atHome` and `out_of_sight` of known persons are updated again (values from homestatus were not used) and set immediately when the camera sees a known person
* (@Schimi1983, @henesseye) Cameras: events of door/window tags (`tag_big_move`, `tag_small_move`, `tag_open`, type 4–6) and of the siren (`home_alarm`, type 7) are written to `LastEventData` of the camera (#255)
* (@Schimi1983) Maintenance: ESLint 9 with the ioBroker configuration, code formatted with prettier and checked in the CI (#216); `node:` prefix for Node.js modules; mocha 12, dev-server 0.8, CodeQL actions v4
* (@Schimi1983) Removed unused variables and code; a camera event variable was created as a global variable
* (@Schimi1983) Configuration and README: "own Netatmo app" renamed to "own access data" to avoid confusion with the Netatmo app on phones and tablets
* (@Schimi1983) State roles: smoke alarm `smoke.active` is `sensor.alarm.fire`, CO alarm `co_detected.active` is `sensor.alarm`, gust angle is `value.direction.wind`

## 4.0.0 (2026-12-02)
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

## 3.2.0 (2026-11-04)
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

## 3.1.0 (2023-01-06)
* (Apollon77) Add support for Bubendorff roller shutters
* (Apollon77) Fix Monitoring State for Welcomes
* (Apollon77) Allow to just use CO2/Smoke sensors
* (Apollon77) Optimize Shutdown procedure

## 3.0.0 (2022-12-14)
* (Apollon77/bluefox) BREAKING CHANGE: Restructure Realtime events to be received via iot instance (iot >= 1.14.0 required)

## 2.1.2 (2022-11-17)
* (bluefox) Added missing objects for `Welcome` devices

## 2.1.1 (2022-09-30)
* (Apollon77) Make sure device types that require custom credentials are not selectable in UI without entering them
* (Apollon77) Fix a potential crash case

## 2.1.0 (2022-09-23)
* (Apollon77) Fix setAway
* (Apollon77) Adjust setAway/setHome message responses to return all errors/responses when multiple calls where done for multiple homes or persons

Older changelog entries can be found in [CHANGELOG_OLD.md](CHANGELOG_OLD.md)

## 2.0.5 (2022-09-16)
* (Apollon77) Catch communication errors better

## 2.0.4 (2022-09-15)
* (Apollon77) Fix crash case with Smoke detector events

## 2.0.3 (2022-09-14)
* (Apollon77) Fixes and Optimizations for Doorbell devices

## 2.0.2 (2022-09-12)
IMPORTANT: This Adapter requires Admin 6.2.14+ to be configured!
* BREAKING: Object structure changes completely and now uses unique IDs instead of names!
* (Apollon77) Change the Authentication method as requested by Netatmo till October 2022
* (Apollon77) Doorbell integration
* (Apollon77) Converted to new APIs, values of several objects might be different
* (Apollon77) Fix crash cases reported by Sentry
* (Apollon77) Adjust setAway to the current API
* (Apollon77) Added setHome function (Welcome only) to mark all or specific persons as home (requires your own API key!)
* (Apollon77) setAway and setHome now also return the result of the call as callback tzo the message
* (Apollon77) Allow to edit floodlight and monitoring-state

## 1.7.1 (2022-03-30)
* (Apollon77) Fix Event cleanup

## 1.7.0 (2022-03-24)
* IMPORTANT: js-controller 3.3.19 is needed at least!
* (Apollon77) Activate events again (manually delete objects once if you get type errors)
* (Apollon77) Adjust some roles and written data to prevent warnings in logs

## 1.6.0 (2022-03-13)
* (Apollon77) Important: In person names (Welcome) in state IDs forbidden characters are now replaces by _!!
* (Apollon77) Fix another potential crash case reported by sentry

## 1.5.1 (2022-03-09)
* (Apollon77) Fix jsonconfig for Client secret

## 1.5.0 (2022-03-08)
* (kyuka-dom) Added support for netatmo carbon monoxide sensor.
* (kyuka-dom) Added support for netatmo smoke alarm.
* (foxriver76) prevent crashes if application limit reached
* (Apollon77) Allow to specify own id/secret in all cases
* (Apollon77/foxriver76) ensure that minimum polling interval of 10 minutes is respected if no individual ID/Secret is provided
* (Apollon77) Several pother fixes and optimizations
* (Apollon77) Add Sentry for crash reporting

## 1.4.4 (2021-07-21)
* (Apollon77) Fix typo that lead to a crash

## 1.4.3 (2021-06-27)
* (Apollon77) Fix typo to fix crash

## 1.4.2 (2021-06-27)
* (bluefox) Removed warnings about the type of states

## 1.4.0 (2021-06-24)
* (bluefox) Added the support of admin5 
* (bluefox) Removed warnings about the type of states

## 1.3.3
* (PArns) removed person history

## 1.3.2
* (PArns) Updated libs & merged pending patches
* (PArns) Changed update interval from 5 to 10 minutes (requested by Netatmo)

## 1.3.1
* (PArns) Fixed event cleanup crash

## 1.3.0
* (HMeyer) Added Netatmo Coach

## 1.2.2
* (PArns) Updated meta info

## 1.2.0
* (PArns) Fixed camera picture for events
* (PArns) Added camera vignette for events
* (PArns) Added camera video for events
* (PArns) Added new sub event type (human, vehicle, animal, unknown)
* (PArns) Added LastEventID within the LastEventData section

## 1.1.7
* (PArns) Added missing lib dependencies

## 1.1.6
* (PArns) Removed GIT requirement and included netatmo lib directly

## 1.1.5
* (PArns) Removed 502 error output if API has backend problems

## 1.1.4
* (PArns) Added support for unnamed modules

## 1.1.1
* (PArns) Simplified setAway

## 1.1.0
* (PArns) Added setAway function (Welcome only) to mark all or specific persons as away (requires your own API key!)

## 1.0.1
* (PArns) Fixed scope problems for presence & welcome (requires your own API key!)

## 1.0.0
* (PArns) Added live camera picture & stream for presence & welcome
* (PArns) Fixed known & unknown face image url for presence & welcome

## 0.6.2
* (PArns) Added name of last seen known face

## 0.6.1
* (PArns) Changed realtime server to use new general realtime server
* (PArns) Changed enums to channels to avoid enum creation
* (PArns) Simplified detection for movement-, known- & unknown- face events

## 0.6.0
* (PArns) Rewritten realtime updates to not need a local server any longer! Realtime updates are now turned on by default if a Welcome or Present cam is available

## 0.5.1
* (PArns) Optimized realtime updates to avoid updates if only movement was detected

## 0.5.0
* (PArns) Added realtime events for Netatmo Welcome

## 0.4.1
* (PArns) Removed log warnings for Wind sensor

## 0.4.0
* (PArns) Added absolute humidity
* (PArns) Added dewpoint

## 0.3.1
* (PArns) Reuse of preconfigured OAuth Client data
* (PArns) Added backward compatibility with existing installations

## 0.3.0
* (wep4you) Initial implementation of Netatmo welcome camera

## 0.2.2
* (PArns) Fixed SumRain24MaxDate & SumRain24Max which won't update in some rare cases

## 0.2.1
* (PArns) Corrected DateTime values & object types

## 0.2.0
* (PArns) Added SumRain1Max/SumRain1MaxDate & SumRain24Max/SumRain24MaxDate to get overall rain max since adapter installation

## 0.1.1
* (PArns) Fixed TemperatureAbsoluteMin/TemperatureAbsoluteMax

## 0.1.0
* (PArns) Fixed CO2 calibrating status
* (PArns) Added last update for devices
* (PArns) Added TemperatureAbsoluteMin/TemperatureAbsoluteMax to get overall temperature min/max since adapter installation

## 0.0.4
* (PArns) Fixed typo/missing parameter in GustStrength

## 0.0.3
* (PArns) Added error handling to prevent exceptions for missing parameters

## 0.0.2
* (PArns) Fixed rain sensor

## 0.0.1
* (PArns) Initial release
