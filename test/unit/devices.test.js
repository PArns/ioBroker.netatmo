// Unit tests of the device modules with a mocked adapter (npm run build first)
const assert = require('node:assert/strict');
const { NetatmoBubendorff } = require('../../build/lib/netatmoBubendorff');
const { NetatmoCoach } = require('../../build/lib/netatmoCoach');
const { NetatmoDoorBell } = require('../../build/lib/netatmoDoorBell');
const { NetatmoStation } = require('../../build/lib/netatmoStation');
const { NetatmoWelcome } = require('../../build/lib/netatmoWelcome');

const HOUR = 60 * 60 * 1000;

function makeAdapter() {
    const adapter = {
        namespace: 'netatmo.0',
        config: { event_time: 12, unknown_person_time: 24 },
        log: { silly() {}, debug() {}, info() {}, warn() {}, error() {} },
        objects: {},
        options: {},
        states: {},
        missing: [],
        forgotten: [],
        async extendOrSetObjectNotExistsAsync(id, obj, options) {
            adapter.objects[id] = obj;
            adapter.options[id] = options;
        },
        async setStateAsync(id, state) {
            assert.notEqual(state.val, undefined, `${id} written without value`);
            adapter.states[id] = state.val;
        },
        async getObjectAsync(id) {
            return adapter.objects[id] || null;
        },
        async getStateAsync(id) {
            id = id.replace('netatmo.0.', '');
            return id in adapter.states ? { val: adapter.states[id], ack: true } : null;
        },
        async setDeviceValue(id, val) {
            await adapter.setStateAsync(id, { val, ack: true });
        },
        async handleMissingDeviceValue(id) {
            adapter.missing.push(id);
        },
        async getForeignObjectsAsync(pattern, type) {
            const prefix = pattern.replace('netatmo.0.', '').replace('*', '');
            const ids = Object.keys(adapter.objects).filter(
                id => id.startsWith(prefix) && adapter.objects[id].type === type,
            );
            return Object.fromEntries(ids.map(id => [`netatmo.0.${id}`, adapter.objects[id]]));
        },
        async delObjectAsync(id) {
            id = id.replace('netatmo.0.', '');
            for (const key of Object.keys(adapter.objects)) {
                if (key === id || key.startsWith(`${id}.`)) {
                    delete adapter.objects[key];
                    delete adapter.states[key];
                }
            }
        },
        forgetObjects(id) {
            adapter.forgotten.push(id);
        },
    };
    return adapter;
}

describe('shutters', () => {
    const shutter = { id: 's:1', type: 'NBR', bridge: 'b', name: 'S' };

    it('writes the reported positions', async () => {
        const adapter = makeAdapter();
        const module = new NetatmoBubendorff({}, adapter);
        await module.handleHome({ id: 'h', modules: [{ ...shutter, current_position: 0, target_position: 100 }] });
        assert.equal(adapter.states['h.s-1.currentPosition'], 0);
        assert.equal(adapter.states['h.s-1.targetPosition'], 100);
        assert.deepEqual(adapter.missing, []);
    });

    it('confirms no position Netatmo did not send', async () => {
        const adapter = makeAdapter();
        const module = new NetatmoBubendorff({}, adapter);
        await module.handleHome({ id: 'h', modules: [{ ...shutter, errorStatus: 'device_unreachable' }] });
        assert.ok(!('h.s-1.currentPosition' in adapter.states));
        assert.ok(!('h.s-1.targetPosition' in adapter.states));
        assert.deepEqual(adapter.missing, ['h.s-1.targetPosition']);
        assert.ok(adapter.objects['h.s-1.targetPosition']);
    });

    it('uses the roles of a blind for the buttons', async () => {
        const adapter = makeAdapter();
        const module = new NetatmoBubendorff({}, adapter);
        await module.handleHome({ id: 'h', modules: [{ ...shutter, firmware_revision: 12, statusReceived: true }] });
        for (const name of ['open', 'close', 'stop']) {
            const { type, role, read, write } = adapter.objects[`h.s-1.${name}`].common;
            assert.deepEqual([type, role, read, write], ['boolean', `button.${name}.blind`, false, true]);
        }
        assert.equal(adapter.objects['h.s-1.info.firmware'].common.role, 'info.firmware');
        assert.equal(adapter.states['h.s-1.info.firmware'], '12');
    });
});

describe('camera and doorbell events', () => {
    const last = 'h.lastEventData.c-1.';
    const base = { home_id: 'h', device_id: 'c:1', push_type: 'NOC-human', event_type: 'human' };
    const full = {
        ...base,
        camera_id: 'c:1',
        event_id: 'e1',
        subevent_id: 's1',
        message: 'Human detected',
        snapshot_url: 'https://snapshot',
        vignette_url: 'https://vignette',
    };

    for (const [name, Module] of Object.entries({ camera: NetatmoWelcome, doorbell: NetatmoDoorBell })) {
        for (const type of ['human', 'animal', 'vehicle']) {
            it(`${name}: ${type} without picture and message clears those of the event before`, async () => {
                const adapter = makeAdapter();
                const module = new Module({}, adapter);
                module.moduleIds = ['c:1'];
                await module.onSocketAlert({ ...full, event_type: type });
                assert.equal(adapter.states[`${last}snapshotUrl`], 'https://snapshot');
                assert.equal(adapter.states[`${last}message`], 'Human detected');
                await module.onSocketAlert({ ...base, event_type: type });
                for (const id of ['message', 'snapshotUrl', 'vignetteUrl', 'eventId', 'subeventId']) {
                    assert.equal(adapter.states[last + id], null, id);
                }
                assert.equal(adapter.states[`${last}cameraId`], 'c:1');
                assert.equal(adapter.states['h.lastEventData.lastEventId'], null);
            });
        }

        it(`${name}: events of other devices and connection events keep the last event`, async () => {
            const adapter = makeAdapter();
            const module = new Module({}, adapter);
            module.moduleIds = ['c:1'];
            await module.onSocketAlert(full);
            const before = { ...adapter.states };
            await module.onSocketAlert({ ...base, device_id: 'c:2' });
            await module.onSocketAlert({ ...base, event_type: 'connection' });
            for (const id of Object.keys(before)) {
                assert.equal(adapter.states[id], before[id], id);
            }
        });
    }

    it('camera: an opened door clears the picture of the person before', async () => {
        const adapter = makeAdapter();
        const module = new NetatmoWelcome({}, adapter);
        module.moduleIds = ['c:1'];
        await module.onSocketAlert(full);
        await module.onSocketAlert({ ...base, event_type: 'tag_open', module_id: 't:1' });
        assert.equal(adapter.states[`${last}vignetteUrl`], null);
        assert.equal(adapter.states[`${last}subeventId`], null);
    });

    it('doorbell: a call without picture keeps the pictures of the other call types', async () => {
        const adapter = makeAdapter();
        adapter.setTimeout = () => undefined;
        adapter.clearTimeout = () => {};
        const module = new NetatmoDoorBell({}, adapter);
        module.moduleIds = ['c:1'];
        await module.onSocketAlert({ ...full, event_type: 'incoming_call' });
        await module.onSocketAlert({ ...base, event_type: 'missed_call' });
        assert.equal(adapter.states['h.c-1.incomingCall.snapshotUrl'], 'https://snapshot');
        assert.equal(adapter.states['h.c-1.missedCall.snapshotUrl'], null);
    });

    it('doorbell: the end of a call keeps the picture of its ring as last picture, not that of another call', async () => {
        const adapter = makeAdapter();
        adapter.setTimeout = () => undefined;
        adapter.clearTimeout = () => {};
        const module = new NetatmoDoorBell({}, adapter);
        module.moduleIds = ['c:1'];
        const alert = (event_type, session_id, extra) =>
            module.onSocketAlert({ ...base, event_type, session_id, ...extra });
        const picture = { snapshot_url: 'https://snapshot', vignette_url: 'https://vignette' };

        await alert('incoming_call', 'call1', picture);
        await alert('accepted_call', 'call1');
        assert.equal(adapter.states[`${last}typename`], 'accepted_call');
        assert.equal(adapter.states[`${last}snapshotUrl`], 'https://snapshot');
        assert.equal(adapter.states[`${last}vignetteUrl`], 'https://vignette');

        // a missed_call can arrive before the incoming_call of its session
        await alert('missed_call', 'call2');
        assert.equal(adapter.states[`${last}snapshotUrl`], null);
        await alert('incoming_call', 'call2', picture);
        assert.equal(adapter.states[`${last}snapshotUrl`], 'https://snapshot');

        // the picture was replaced by another event in between
        await alert('human', undefined, { snapshot_url: 'https://human' });
        await alert('missed_call', 'call2');
        assert.equal(adapter.states[`${last}snapshotUrl`], null);

        // messages without session_id: accepted/missed belong to the last ring
        await alert('incoming_call', undefined, picture);
        await alert('missed_call', undefined);
        assert.equal(adapter.states[`${last}snapshotUrl`], 'https://snapshot');
        await alert('incoming_call', undefined);
        assert.equal(adapter.states[`${last}snapshotUrl`], null);
    });
});

describe('event history', () => {
    const event = (id, time, extra) => ({ id, type: 'outdoor', time: Math.floor(time / 1000), module_id: 'c:1', ...extra });

    it('creates the channels of the sub-events with names in all languages', async () => {
        const adapter = makeAdapter();
        const module = new NetatmoWelcome({}, adapter);
        const subevents = [
            { type: 'human', message: 'a' },
            { type: 'vehicle', message: 'b' },
        ];
        await module.handleEvent(event('e1', Date.now(), { subevents }), 'h', []);
        for (const id of ['h.events.e1.presence', 'h.events.e1.presence.event-1', 'h.events.e1.presence.event-2']) {
            assert.equal(adapter.objects[id].type, 'channel');
            assert.equal(Object.keys(adapter.objects[id].common.name).length, 11);
        }
        // every state has all its parents
        for (const id of Object.keys(adapter.objects).filter(i => i.startsWith('h.events.'))) {
            assert.ok(adapter.objects[id.substring(0, id.lastIndexOf('.'))], id);
        }
    });

    it('writes a video link only with the address of the camera', async () => {
        const adapter = makeAdapter();
        const module = new NetatmoWelcome({}, adapter);
        const video = { video_id: 'v' };
        await module.handleEvent(event('e1', Date.now(), video), 'h', [{ id: 'c:1' }]);
        await module.handleEvent(event('e2', Date.now(), video), 'h', [{ id: 'c:1', vpn_url: 'https://vpn' }]);
        assert.ok(!('h.events.e1.videoUrl' in adapter.states));
        assert.equal(adapter.states['h.events.e2.videoUrl'], 'https://vpn/vod/v/index.m3u8');
    });

    it('deletes expired events with their sub-events, but no sub-event alone', async () => {
        const adapter = makeAdapter();
        const module = new NetatmoWelcome({}, adapter);
        const now = Date.now();
        const old = Math.floor((now - 13 * HOUR) / 1000);
        await module.handleEvent(event('new', now, { subevents: [{ type: 'human', message: 'a', time: old }] }), 'h', []);
        await module.handleEvent(event('old', now, { subevents: [{ type: 'human', message: 'a' }] }), 'h', []);
        adapter.states['h.events.old.time'] = old * 1000;
        await module.cleanUpEvents('h');
        assert.ok(adapter.objects['h.events.new.presence.event-1.time']);
        assert.deepEqual(Object.keys(adapter.objects).filter(id => id.startsWith('h.events.old')), []);
        assert.deepEqual(adapter.forgotten, ['netatmo.0.h.events.old']);
    });

    it('forgets the objects of a deleted unknown person', async () => {
        const adapter = makeAdapter();
        const module = new NetatmoWelcome({}, adapter);
        await module.handlePerson({ id: 'p1', last_seen: Math.floor(Date.now() / 1000) }, 'h');
        await module.handlePerson({ id: 'p2', last_seen: Math.floor(Date.now() / 1000) }, 'h');
        adapter.states['h.persons.unknown.p1.lastSeen'] = Date.now() - 25 * HOUR;
        await module.cleanUpUnknownPersons('h');
        assert.deepEqual(adapter.forgotten, ['netatmo.0.h.persons.unknown.p1']);
        assert.ok(adapter.objects['h.persons.unknown.p2']);
    });
});

describe('weather station', () => {
    it('names the gust strength, but keeps the name of existing objects', async () => {
        const adapter = makeAdapter();
        const station = new NetatmoStation({}, adapter);
        await station.handleWind({ dashboard_data: { WindStrength: 5, GustStrength: 9 } }, 'h.w');
        assert.equal(adapter.objects['h.w.wind.windStrength'].common.name, 'Wind strength');
        assert.equal(adapter.objects['h.w.wind.gustStrength'].common.name, 'Gust strength');
        assert.deepEqual(adapter.options['h.w.wind.gustStrength'], { preserve: { common: ['name'] } });
    });

    it('uses the detailed roles for rain, pressure and firmware', async () => {
        const adapter = makeAdapter();
        const role = id => adapter.objects[id].common.role;
        const station = new NetatmoStation({}, adapter);
        const data = { Rain: 0.1, sum_rain_1: 0.3, sum_rain_24: 2, Pressure: 1010, pressure_trend: 'up' };
        await station.handleRain({ dashboard_data: data }, 'h.r');
        // Rain is the last measurement, only the sums have the roles of a period
        assert.equal(role('h.r.rain.rain'), 'value');
        assert.equal(role('h.r.rain.sumRain1'), 'value.rain.hour');
        assert.equal(role('h.r.rain.sumRain24'), 'value.rain');
        await station.handlePressure({ dashboard_data: data }, 'h.s');
        await station.handleStatus({ firmware: 200 }, 'h.s');
        const coach = new NetatmoCoach({}, adapter);
        await coach.handlePressure({ dashboard_data: data }, 'c');
        await coach.handleInfo({ firmware: 200 }, 'c');
        for (const id of ['h.s', 'c']) {
            assert.equal(role(`${id}.pressure.pressureTrend`), 'value.pressure.tendency');
            assert.equal(adapter.states[`${id}.pressure.pressureTrend`], 'up');
            assert.equal(role(`${id}.info.firmware`), 'info.firmware');
            assert.equal(adapter.states[`${id}.info.firmware`], '200');
        }
    });
});
