// Unit tests of the id names and the migration to version 5 (npm run build first)
const { expect } = require('chai');
const { idName, idPath } = require('../../build/lib/ids');
const { migrateObjects } = require('../../build/lib/migration');

describe('ids', () => {
    it('converts names to camelCase', () => {
        expect(idName('LastUpdate')).to.equal('lastUpdate');
        expect(idName('snapshot_url')).to.equal('snapshotUrl');
        expect(idName('incoming_call')).to.equal('incomingCall');
        expect(idName('SumRain24Max')).to.equal('sumRain24Max');
        expect(idName('CO2')).to.equal('co2');
        expect(idName('date_setup')).to.equal('setupDate');
        expect(idName('Last_fw_Upgrade')).to.equal('lastFirmwareUpgrade');
        expect(idName('targetPosition')).to.equal('targetPosition');
    });
    it('keeps device and home ids', () => {
        expect(idName('70-ee-50-13-66-18')).to.equal('70-ee-50-13-66-18');
        expect(idName('5eea11c3c20743509886b280')).to.equal('5eea11c3c20743509886b280');
        expect(idName('event-1')).to.equal('event-1');
        expect(idPath('5eea.70-ee-50-6e-bb-74.incoming_call.LastEvent')).to.equal('5eea.70-ee-50-6e-bb-74.incomingCall.lastEvent');
    });
});

describe('migrateObjects', () => {
    function makeAdapter(objects, states) {
        const log = [];
        return {
            namespace: 'netatmo.0',
            log: { info: m => log.push(m), warn: m => log.push(`WARN ${m}`), debug() {} },
            logs: log,
            // like js-controller: without a type only states are returned
            async getForeignObjectsAsync(pattern, type) {
                const result = {};
                for (const [id, obj] of Object.entries(objects)) {
                    if (obj.type === (type || 'state')) {
                        result[id] = JSON.parse(JSON.stringify(obj));
                    }
                }
                return result;
            },
            async getForeignObjectAsync(id) {
                return objects[id] || null;
            },
            async setForeignObjectAsync(id, obj) {
                objects[id] = obj;
            },
            async extendForeignObjectAsync(id, obj) {
                objects[id].common = { ...objects[id].common, ...obj.common };
            },
            async delForeignObjectAsync(id) {
                delete objects[id];
                delete states[id];
            },
            async getForeignStateAsync(id) {
                return states[id] || null;
            },
            async setForeignStateAsync(id, state) {
                states[id] = state;
            },
        };
    }
    const date = 'Wed Dec 09 2026 19:49:33 GMT+0100 (Mitteleuropäische Normalzeit)';

    it('moves objects, keeps history settings and converts dates', async () => {
        const objects = {
            'netatmo.0.h.dev.LastUpdate': { _id: 'netatmo.0.h.dev.LastUpdate', type: 'state', common: { type: 'string', role: 'date', custom: { 'history.0': { enabled: true } } }, native: {} },
            'netatmo.0.h.dev.Temperature': { _id: 'netatmo.0.h.dev.Temperature', type: 'channel', common: { name: 'Temperature' }, native: {} },
            'netatmo.0.h.dev.Temperature.Temperature': { _id: 'netatmo.0.h.dev.Temperature.Temperature', type: 'state', common: { type: 'number', role: 'value.temperature' }, native: {} },
            'netatmo.0.h.LastEventData': { _id: 'netatmo.0.h.LastEventData', type: 'folder', common: { name: 'LastEventData' }, native: {} },
            'netatmo.0.h.LastEventData.dev.time': { _id: 'netatmo.0.h.LastEventData.dev.time', type: 'state', common: { type: 'string', role: 'date' }, native: {} },
            'netatmo.0.h.LastEventData.dev.snapshot_key': { _id: 'x', type: 'state', common: { type: 'string', role: 'text' }, native: {} },
            'netatmo.0.info.connection': { _id: 'netatmo.0.info.connection', type: 'state', common: { type: 'boolean', role: 'indicator.connected' }, native: {} },
        };
        const states = {
            'netatmo.0.h.dev.LastUpdate': { val: date, ts: 1, lc: 1 },
            'netatmo.0.h.dev.Temperature.Temperature': { val: 8.8, ts: 2, lc: 2 },
            'netatmo.0.h.LastEventData.dev.time': { val: '2026-12-09T18:00:00.000Z', ts: 3, lc: 3 },
        };
        const adapter = makeAdapter(objects, states);
        await migrateObjects(adapter);

        expect(Object.keys(objects).sort()).to.deep.equal([
            'netatmo.0.h.dev.lastUpdate',
            'netatmo.0.h.dev.temperature',
            'netatmo.0.h.dev.temperature.temperature',
            'netatmo.0.h.lastEventData',
            'netatmo.0.h.lastEventData.dev.time',
            'netatmo.0.info.connection',
        ]);
        expect(objects['netatmo.0.h.dev.lastUpdate'].common.type).to.equal('number');
        expect(objects['netatmo.0.h.dev.lastUpdate'].common.custom).to.deep.equal({ 'history.0': { enabled: true } });
        expect(states['netatmo.0.h.dev.lastUpdate'].val).to.equal(Date.parse(date));
        expect(states['netatmo.0.h.dev.temperature.temperature'].val).to.equal(8.8);
        expect(objects['netatmo.0.h.lastEventData.dev.time'].common.type).to.equal('number');
        expect(states['netatmo.0.h.lastEventData.dev.time'].val).to.equal(Date.parse('2026-12-09T18:00:00.000Z'));

        // second start: nothing left to do
        adapter.logs.length = 0;
        await migrateObjects(adapter);
        expect(adapter.logs).to.deep.equal([]);
    });

    it('does not overwrite a newer value of an existing new object', async () => {
        const objects = {
            'netatmo.0.h.dev.Noise': { _id: 'netatmo.0.h.dev.Noise', type: 'state', common: { type: 'number', role: 'value' }, native: {} },
            'netatmo.0.h.dev.noise': { _id: 'netatmo.0.h.dev.noise', type: 'state', common: { type: 'number', role: 'value' }, native: {} },
        };
        const states = { 'netatmo.0.h.dev.Noise': { val: 30, ts: 1 }, 'netatmo.0.h.dev.noise': { val: 40, ts: 5 } };
        await migrateObjects(makeAdapter(objects, states));
        expect(states['netatmo.0.h.dev.noise'].val).to.equal(40);
        expect(objects['netatmo.0.h.dev.Noise']).to.equal(undefined);
    });
});
