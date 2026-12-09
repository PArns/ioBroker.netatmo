// Unit tests of the Netatmo API class with a mocked fetch (npm run build first)
const { expect } = require('chai');
const { NetatmoApi } = require('../../build/lib/netatmoLib');

function makeAdapter() {
    const timers = new Set();
    return {
        log: { debug() {}, info() {}, warn() {}, error() {}, silly() {} },
        setTimeout(fn, ms) {
            const t = setTimeout(fn, Math.min(ms, 5));
            timers.add(t);
            return t;
        },
        clearTimeout(t) {
            clearTimeout(t);
        },
        setState() {
            return Promise.resolve();
        },
    };
}

function json(status, body, headers = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
    });
}

describe('NetatmoApi', () => {
    const originalFetch = global.fetch;
    let calls;
    afterEach(() => {
        global.fetch = originalFetch;
    });

    function mockFetch(handler) {
        calls = [];
        global.fetch = async (url, options) => {
            calls.push({ url: String(url), options });
            return handler(String(url), options, calls.length);
        };
    }

    const budget = () => {
        const kinds = [];
        return { kinds, record: k => kinds.push(k), onLimitReached() {} };
    };

    it('logs in with stored tokens and waits for the login before requests', async () => {
        mockFetch(url => {
            if (url.includes('/oauth2/token')) {
                return json(200, { access_token: 'A2', refresh_token: 'R2', expires_in: 10800 });
            }
            return json(200, { body: { devices: [{ _id: 'x', data_type: [] }] } });
        });
        const api = new NetatmoApi(makeAdapter(), null);
        const stations = api.getStationsData();
        await api.authenticate({ client_id: 'id', client_secret: 's', access_token: 'A1', refresh_token: 'R1' });
        expect((await stations).map(d => d._id)).to.deep.equal(['x']);
        expect(api.access_token).to.equal('A2');
        expect(calls[1].options.headers.Authorization).to.equal('Bearer A2');
        api.stop();
    });

    it('refreshes an expired token once and repeats the request', async () => {
        mockFetch((url, options, n) => {
            if (url.includes('/oauth2/token')) {
                return json(200, { access_token: 'NEW', refresh_token: 'R3' });
            }
            if (n === 1) {
                return json(403, { error: { code: 3, message: 'Access token expired' } });
            }
            return json(200, { body: { devices: [] } });
        });
        const api = new NetatmoApi(makeAdapter(), null);
        api.access_token = 'OLD';
        api.refresh_token = 'R2';
        await api.getCoachData();
        expect(calls.map(c => c.url.split('?')[0].replace('https://api.netatmo.com', ''))).to.deep.equal([
            '/api/gethomecoachsdata',
            '/oauth2/token',
            '/api/gethomecoachsdata',
        ]);
        expect(calls[2].options.headers.Authorization).to.equal('Bearer NEW');
    });

    it('pauses the requests after the request limit', async () => {
        mockFetch(() => json(429, { error: { code: 26, message: 'User usage reached' } }, { 'retry-after': '120' }));
        const api = new NetatmoApi(makeAdapter(), budget());
        api.access_token = 'A';
        const err = await api.getStationsData().catch(e => e);
        expect(err.rateLimited).to.equal(true);
        expect(err.transient).to.equal(true);
        const blocked = await api.getStationsData().catch(e => e);
        expect(blocked.rateLimited).to.equal(true);
        expect(calls).to.have.length(1);
    });

    it('marks the requests of poll() for the request budget, also across awaits', async () => {
        mockFetch(() => json(200, { body: { homes: [{ id: 'h', modules: [{ id: 'm', type: 'NDB' }] }], home: { id: 'h' } } }));
        const b = budget();
        const api = new NetatmoApi(makeAdapter(), b);
        api.access_token = 'A';
        await api.poll('home', () => api.homedataExtended(['NDB']));
        await api.setState('h', 'm', 'monitoring', 'on');
        expect(b.kinds).to.deep.equal(['poll:home', 'poll:home', 'poll:home', 'other']);
        api.stop();
    });

    it('reports a permanent error when the stored tokens are invalid', async () => {
        mockFetch(() => json(400, { error: 'invalid_grant' }));
        const api = new NetatmoApi(makeAdapter(), null);
        let emitted;
        api.on('error', e => (emitted = e));
        const err = await api
            .authenticate({ client_id: 'id', client_secret: 's', access_token: 'A', refresh_token: 'R' })
            .catch(e => e);
        expect(err.message).to.include('authenticate again');
        expect(emitted).to.equal(err);
    });
});
