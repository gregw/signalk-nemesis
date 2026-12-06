'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {AutoTcfs} = require('../lib/cyca-auto-tcf');

function make(answers, opts = {}) {
    const tcf = new Map(Object.entries(opts.tcf || {}));
    const done = new Set(opts.done || []);
    const calls = [];
    const a = new AutoTcfs({
        getTcfs: async () => {
            calls.push('get');
            const x = answers.shift();
            if (x instanceof Error) throw x;
            return x;
        },
        apply: async (t) => {
            calls.push(['apply', t]);
            for (const [k, v] of Object.entries(t)) tcf.set(k, v);
        },
        tcfOf: (id) => tcf.get(id) ?? 1,
        isDone: (id) => done.has(id),
        markDone: async (id) => {
            done.add(id);
        },
        retryMs: 1000,
        clock: () => 5000
    });
    return {a, tcf, done, calls};
}

const rows = [
    {ids: ['self'], tcf: 1.05},
    {ids: ['cyca:1', '503000001'], tcf: 0.98},
    {ids: ['503000002'], tcf: 1.1}
];

test('sets only the TCFs still at 1.000, then is done for the race', async () => {
    const {a, tcf, done} = make([{rows}], {tcf: {503000002: 1.2}});
    a.setRace(196);
    await a.running;
    assert.deepEqual(Object.fromEntries(tcf), {503000002: 1.2, self: 1.05, 'cyca:1': 0.98, 503000001: 0.98});
    assert.ok(done.has(196));
    assert.deepEqual(a.toJSON(), {state: 'done', set: 3, t: 5000});
});

test('no TCFs yet or a failed fetch: tries again every retryMs until there are', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {a, tcf, calls} = make([{rows: []}, new Error('502'), {error: 'race detail: timeout'}, {rows}]);
    a.setRace(196);
    await a.running;
    assert.equal(a.toJSON().state, 'waiting');
    assert.equal(a.toJSON().nextT, 6000);
    for (let i = 0; i < 3; i++) {
        t.mock.timers.tick(1000);
        await a.running;
    }
    assert.equal(calls.filter((c) => c === 'get').length, 4);
    assert.equal(tcf.get('self'), 1.05);
    assert.equal(a.toJSON().state, 'done');
});

test('a race already done is left alone; another race or off cancels a pending retry', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {a, calls} = make([{rows: []}], {done: [196]});
    a.setRace(196);
    assert.deepEqual(a.toJSON(), {state: 'done', t: null});
    assert.equal(calls.length, 0);
    a.setRace(197);
    await a.running;
    assert.equal(a.toJSON().state, 'waiting');
    a.setRace(null);
    t.mock.timers.tick(5000);
    assert.equal(calls.filter((c) => c === 'get').length, 1, 'no retry after off');
    assert.equal(a.toJSON(), null);
});
