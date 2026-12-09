// Unit tests of the compiled helpers (npm run build first)
const { expect } = require('chai');
const { calcDewPoint } = require('../../build/lib/dewPoint');
const { serializeParams, filterHomeData, mergeHomeStatus } = require('../../build/lib/netatmoLib');
const { RequestBudget } = require('../../build/lib/requestBudget');
const { fileTime, safeName } = require('../../build/lib/pictureStore');

describe('dewPoint', () => {
    // reference values of the former "dewpoint" package 1.0.0
    const cases = [
        [0, 20, 50, 9.255174598981256, 7.242646145636156],
        [350, -5, 80, -7.584871050435557, 2.063578245715608],
        [1200, 30.4, 33, 12.31796330883635, 10.304415066359086],
    ];
    for (const [h, t, rh, dp, x] of cases) {
        it(`elevation ${h} m, ${t} °C, ${rh} %`, () => {
            const result = calcDewPoint(h, t, rh);
            expect(result.dp).to.be.closeTo(dp, 1e-9);
            expect(result.x).to.be.closeTo(x, 1e-9);
        });
    }
});

describe('serializeParams', () => {
    it('serializes arrays with indices and skips undefined', () => {
        expect(serializeParams({ home_id: 'a:b', gateway_types: ['NDB', 'NSD'], x: undefined, y: null })).to.deep.equal([
            'home_id=a%3Ab',
            'gateway_types%5B0%5D=NDB',
            'gateway_types%5B1%5D=NSD',
            'y=',
        ]);
    });
});

describe('home data', () => {
    const data = () => ({
        homes: [
            {
                id: 'h1',
                modules: [
                    { id: 'cam', type: 'NACamera' },
                    { id: 'tag', type: 'NACamDoorTag', bridge: 'cam' },
                    { id: 'bell', type: 'NDB' },
                ],
                events: [
                    { id: 'e1', module_id: 'cam', type: 'movement', time: 1 },
                    { id: 'e2', module_id: 'bell', type: 'incoming_call', time: 2 },
                ],
            },
        ],
    });

    it('filters modules and events by gateway type', () => {
        const result = filterHomeData(data(), ['NDB']);
        expect(result.homes[0].modules.map(m => m.id)).to.deep.equal(['bell']);
        expect(result.homes[0].events.map(e => e.id)).to.deep.equal(['e2']);
        const cams = filterHomeData(data(), ['NACamera']);
        expect(cams.homes[0].modules.map(m => m.id)).to.deep.equal(['cam', 'tag']);
    });

    it('removes homes without modules of the type', () => {
        const result = filterHomeData(data(), ['NBG']);
        expect(result.homes[0].modules).to.equal(undefined);
        expect(result.homes[0].events).to.equal(undefined);
    });

    it('merges homestatus, errors and persons', () => {
        const home = { id: 'h1', modules: [{ id: 'bell', type: 'NDB' }], persons: [{ id: 'p1' }] };
        let unknown = 0;
        mergeHomeStatus(
            home,
            {
                home: {
                    id: 'h1',
                    modules: [
                        { id: 'bell', type: 'NDB', wifi_strength: 50 },
                        { id: 'station', type: 'NAMain' },
                    ],
                    persons: [{ id: 'p1', out_of_sight: false }],
                },
                errors: [{ id: 'bell', code: 6 }],
            },
            { home: { id: 'h1', events: [{ id: 'e1' }] } },
            ['NDB'],
            () => unknown++,
        );
        expect(home.modules[0]).to.include({ wifi_strength: 50, statusReceived: true, errorStatus: 'device_unreachable' });
        expect(home.persons[0].out_of_sight).to.equal(false);
        expect(home.events).to.have.length(1);
        // a weather station of another type does not invalidate the cached home structure
        expect(unknown).to.equal(0);
    });
});

describe('RequestBudget', () => {
    const adapter = {
        log: { debug() {}, info() {}, warn() {} },
        setTimeout: () => 1,
        clearTimeout() {},
    };

    it('plans the shortest intervals while the budget is sufficient', () => {
        const budget = new RequestBudget(adapter, { shared: false });
        const plan = budget.plan(['weather', 'home']);
        expect(plan.intervals).to.deep.equal({ weather: 10, home: 5 });
        expect(plan.limited).to.equal(false);
    });

    it('uses longer intervals for the shared app', () => {
        const budget = new RequestBudget(adapter, { shared: true });
        expect(budget.plan(['home']).intervals.home).to.equal(20);
    });

    it('describes the plan', () => {
        expect(RequestBudget.describe({ weather: 10 }, 'de')).to.equal('Wetterstation alle 10 min');
        expect(RequestBudget.describe({}, 'en')).to.equal('no devices selected');
    });
});

describe('pictureStore helpers', () => {
    it('formats the file time and sanitizes names', () => {
        expect(fileTime(new Date(2026, 11, 9, 8, 5, 3).getTime())).to.equal('20261209-080503');
        expect(safeName('a:b.c d')).to.equal('a_b_c_d');
    });
});
