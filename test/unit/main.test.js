// Unit tests of the adapter class with a mocked adapter-core (npm run build first)
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

/** Adapter base class with objects and states in memory; own writes come back as stateChange like in js-controller */
class FakeAdapter extends EventEmitter {
    constructor(options) {
        super();
        this.namespace = `${options.name}.0`;
        this.config = {};
        this.objects = {};
        this.states = {};
        this.writes = [];
        this.sent = [];
        this.logs = [];
        this.log = {};
        for (const level of ['silly', 'debug', 'info', 'warn', 'error']) {
            this.log[level] = text => this.logs.push(`${level}: ${text}`);
        }
    }
    async extendObjectAsync(id, obj, options) {
        this.objects[id] = JSON.parse(JSON.stringify(obj));
        this.lastExtendOptions = options;
    }
    async getObjectAsync(id) {
        return this.objects[id] || null;
    }
    async getStateAsync(id) {
        return this.states[id] || null;
    }
    async setStateAsync(id, state) {
        this.states[id] = { ...state };
        this.writes.push([id, state.val, state.ack]);
        this.emit('stateChange', `${this.namespace}.${id}`, this.states[id]);
    }
    sendTo(to, command, message, callback) {
        this.sent.push({ to, command, message, callback });
    }
}

/** Loads main.js with the fake instead of adapter-core, which needs an installed js-controller */
function loadMain() {
    const core = require.resolve('@iobroker/adapter-core');
    const main = require.resolve('../../build/main.js');
    const original = require.cache[core];
    require.cache[core] = { id: core, filename: core, loaded: true, exports: { Adapter: FakeAdapter } };
    delete require.cache[main];
    try {
        return require(main);
    } finally {
        delete require.cache[main];
        if (original) {
            require.cache[core] = original;
        } else {
            delete require.cache[core];
        }
    }
}

const createAdapter = loadMain();
const settle = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));

const ID = 'home.cam.info.monitoring';
const SWITCH = {
    type: 'state',
    common: { name: 'x', type: 'string', role: 'state', read: true, write: true },
    native: { homeId: 'h', moduleId: 'm', field: 'monitoring' },
};

/** Adapter with an API whose setState calls are answered by the test */
function makeAdapter() {
    const adapter = createAdapter({});
    const calls = [];
    adapter.api = {
        setState: (...args) => new Promise((resolve, reject) => calls.push({ args, resolve, reject })),
    };
    const updates = [];
    adapter.welcome = { situativeUpdate: (...args) => updates.push(args) };
    adapter.command = (id, val) => {
        adapter.states[id] = { val, ack: false };
        adapter.emit('stateChange', `netatmo.0.${id}`, adapter.states[id]);
    };
    return { adapter, calls, updates };
}

describe('commands', () => {
    it('a rejected command gets the last value of the device and sends nothing', async () => {
        const { adapter, calls, updates } = makeAdapter();
        await adapter.extendOrSetObjectNotExistsAsync(ID, SWITCH);
        await adapter.setDeviceValue(ID, 'on');
        adapter.command(ID, 'off');
        await settle();
        assert.deepEqual(calls[0].args, ['h', 'm', 'monitoring', 'off', undefined]);
        assert.deepEqual(adapter.states[ID], { val: 'off', ack: false });
        calls[0].reject(new Error('device unreachable'));
        await settle();
        assert.deepEqual(adapter.states[ID], { val: 'on', ack: true });
        assert.equal(calls.length, 1);
        assert.equal(updates.length, 0);
        assert.ok(adapter.logs.includes(`error: Cannot set state ${ID}: device unreachable`));
    });

    it('a rejected command without known value is confirmed as unknown', async () => {
        const { adapter, calls } = makeAdapter();
        await adapter.extendOrSetObjectNotExistsAsync(ID, SWITCH);
        adapter.command(ID, 'off');
        await settle();
        calls[0].reject(new Error('x'));
        await settle();
        assert.deepEqual(adapter.states[ID], { val: null, ack: true });
    });

    it('after two quick commands only the result of the last one counts', async () => {
        const { adapter, calls, updates } = makeAdapter();
        await adapter.extendOrSetObjectNotExistsAsync(ID, SWITCH);
        await adapter.setDeviceValue(ID, 'on');
        adapter.command(ID, 'off');
        adapter.command(ID, 'on');
        await settle();
        calls[0].reject(new Error('busy'));
        await settle();
        assert.deepEqual(adapter.states[ID], { val: 'on', ack: false });
        calls[1].resolve('ok');
        await settle();
        assert.deepEqual(updates, [['h', 'm']]);
        assert.equal(adapter.runningCommands.size, 0);
    });

    it('a command for a device that was not reported since the start uses the stored object', async () => {
        const { adapter, calls } = makeAdapter();
        adapter.objects[ID] = SWITCH;
        adapter.command(ID, 'off');
        await settle();
        assert.deepEqual(calls[0].args, ['h', 'm', 'monitoring', 'off', undefined]);
    });

    it('a command for a device type that is switched off is rejected without a request', async () => {
        const { adapter, calls } = makeAdapter();
        adapter.welcome = null;
        adapter.objects[ID] = SWITCH;
        adapter.command(ID, 'off');
        await settle();
        assert.equal(calls.length, 0);
        assert.deepEqual(adapter.states[ID], { val: null, ack: true });
    });

    it('states that switch nothing are not touched', async () => {
        const { adapter, calls } = makeAdapter();
        adapter.objects.own = { type: 'state', common: { type: 'number', role: 'state', write: true }, native: {} };
        adapter.command('own', 5);
        adapter.emit('stateChange', 'iot.0.services.custom_netatmo', { val: '{}', ack: false });
        await settle();
        assert.deepEqual(adapter.states.own, { val: 5, ack: false });
        assert.equal(adapter.writes.length, 0);
        assert.equal(calls.length, 0);
    });

    it('a rejected button is not written', async () => {
        const { adapter, calls } = makeAdapter();
        adapter.bubendorff = { situativeUpdate() {} };
        const native = { homeId: 'h', moduleId: 'm', bridgeId: 'b', field: 'target_position', setValue: 100 };
        await adapter.extendOrSetObjectNotExistsAsync('home.shutter.open', { ...SWITCH, native });
        adapter.command('home.shutter.open', true);
        await settle();
        assert.deepEqual(calls[0].args, ['h', 'm', 'target_position', 100, 'b']);
        calls[0].reject(new Error('x'));
        await settle();
        assert.equal(adapter.writes.length, 0);
    });

    for (const stored of [false, true]) {
        it(`only the press of a button is sent (object ${stored ? 'stored' : 'reported'})`, async () => {
            const { adapter, calls } = makeAdapter();
            adapter.bubendorff = { situativeUpdate() {} };
            const id = 'home.shutter.stop';
            const button = { ...SWITCH, native: { homeId: 'h', moduleId: 'm', field: 'target_position', setValue: -1 } };
            if (stored) {
                adapter.objects[id] = button;
            } else {
                await adapter.extendOrSetObjectNotExistsAsync(id, button);
            }
            for (const val of [false, 0, 'false', null]) {
                adapter.command(id, val);
                await settle();
            }
            assert.equal(calls.length, 0);
            // a push button widget writes true and right after it false
            adapter.command(id, true);
            adapter.command(id, false);
            await settle();
            assert.deepEqual(calls.map(c => c.args[3]), [-1]);
            calls[0].resolve('ok');
            await settle();
            assert.equal(adapter.runningCommands.size, 0);
        });
    }

    it('a switch still sends false', async () => {
        const { adapter, calls } = makeAdapter();
        await adapter.extendOrSetObjectNotExistsAsync(ID, SWITCH);
        adapter.command(ID, false);
        await settle();
        assert.deepEqual(calls[0].args, ['h', 'm', 'monitoring', false, undefined]);
    });
});

describe('device without value', () => {
    it('an open command gets the last known value, also the one of the last run', async () => {
        const { adapter } = makeAdapter();
        adapter.states[ID] = { val: 'on', ack: true };
        await adapter.handleMissingDeviceValue(ID);
        assert.equal(adapter.writes.length, 0);
        adapter.states[ID] = { val: 'off', ack: false };
        await adapter.handleMissingDeviceValue(ID);
        assert.deepEqual(adapter.states[ID], { val: 'on', ack: true });
    });

    it('a command Netatmo has not answered yet stays open', async () => {
        const { adapter, calls } = makeAdapter();
        await adapter.extendOrSetObjectNotExistsAsync(ID, SWITCH);
        await adapter.setDeviceValue(ID, 'on');
        adapter.command(ID, 'off');
        await adapter.handleMissingDeviceValue(ID);
        assert.deepEqual(adapter.states[ID], { val: 'off', ack: false });
        calls[0].resolve('ok');
        await settle();
        await adapter.handleMissingDeviceValue(ID);
        assert.deepEqual(adapter.states[ID], { val: 'on', ack: true });
    });

    it('a state that does not exist is not created', async () => {
        const { adapter } = makeAdapter();
        await adapter.handleMissingDeviceValue(ID);
        assert.deepEqual(adapter.states, {});
    });
});

describe('object cache', () => {
    it('creates a deleted object and its children again, others stay cached', async () => {
        const { adapter } = makeAdapter();
        const channel = { type: 'channel', common: { name: 'x' }, native: {} };
        for (const id of ['h.persons.unknown.p1', 'h.persons.unknown.p1.id', 'h.persons.unknown.p11']) {
            await adapter.extendOrSetObjectNotExistsAsync(id, channel);
        }
        adapter.objects = {};
        adapter.forgetObjects('netatmo.0.h.persons.unknown.p1');
        for (const id of ['h.persons.unknown.p1', 'h.persons.unknown.p1.id', 'h.persons.unknown.p11']) {
            await adapter.extendOrSetObjectNotExistsAsync(id, channel);
        }
        assert.deepEqual(Object.keys(adapter.objects), ['h.persons.unknown.p1', 'h.persons.unknown.p1.id']);
    });
});

describe('messages', () => {
    const send = (adapter, command, message) =>
        adapter.emit('message', { command, message, from: 'system.adapter.javascript.0', callback: { id: 1 } });

    it('answers unknown commands and setAway/setHome without cameras', async () => {
        const { adapter } = makeAdapter();
        adapter.welcome = null;
        send(adapter, 'nonsense');
        send(adapter, 'setAway');
        send(adapter, 'setHome', { homeId: 'h' });
        await settle();
        assert.deepEqual(adapter.sent[0].message, { error: 'Unknown command: nonsense' });
        for (const { message } of adapter.sent.slice(1)) {
            assert.match(message.err, /Cameras are not enabled/);
            assert.deepEqual(message.res, []);
        }
        assert.equal(adapter.sent.length, 3);
    });

    it('passes setAway and setHome to the cameras', async () => {
        const { adapter } = makeAdapter();
        adapter.welcome = {
            setAway: async data => ({ err: null, res: ['away', data] }),
            setHome: async data => ({ err: null, res: ['home', data] }),
        };
        send(adapter, 'setAway', { homeId: 'h' });
        send(adapter, 'setHome', { homeId: 'h' });
        await settle();
        assert.deepEqual(adapter.sent.map(s => s.message.res), [['away', { homeId: 'h' }], ['home', { homeId: 'h' }]]);
    });

    it('writes no client secret and no login code to the log', async () => {
        const { adapter } = makeAdapter();
        let used;
        adapter.api.getOAuth2AuthenticateStartLink = args => ((used = args), { url: 'https://x', state: 'S' });
        send(adapter, 'getOAuthStartLink', { client_id: 'id', client_secret: 'TOPSECRET', scopes: {} });
        send(adapter, 'oauth2Callback', { code: 'LOGINCODE' });
        send(adapter, 'oauth2Callback', { code: 'LOGINCODE', state: 'unknown' });
        await settle();
        const log = adapter.logs.join('\n');
        assert.ok(!log.includes('TOPSECRET'));
        assert.ok(!log.includes('LOGINCODE'));
        assert.ok(log.includes('"client_id":"id"'));
        // the login itself still uses the real secret
        assert.equal(used.client_secret, 'TOPSECRET');
    });
});
