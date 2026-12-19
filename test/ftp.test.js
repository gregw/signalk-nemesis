'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const {connect, withSession} = require('../lib/ftp');
const {ftpSim} = require('./sim/ftp-sim');

const files = () =>
    new Map([
        ['/anon/gen/radar/IDR713.T.202612190921.png', Buffer.from('frame 0921')],
        ['/anon/gen/radar/IDR713.T.202612190926.png', Buffer.from('frame 0926')],
        ['/anon/gen/radar/IDR714.T.202612190926.png', Buffer.from('other range')],
        ['/anon/gen/radar/IDR71.gif', Buffer.from('loop')]
    ]);

test('logs in, lists with a pattern and fetches a file', async (t) => {
    const srv = await ftpSim({files: files()});
    t.after(() => srv.close());
    const out = await withSession({host: '127.0.0.1', port: srv.port}, async (s) => {
        await s.cwd('/anon/gen/radar');
        return {
            names: await s.list('IDR713.T.*'),
            none: await s.list('IDR999.T.*'),
            body: await s.get('IDR713.T.202612190926.png')
        };
    });
    assert.deepEqual(out.names, ['IDR713.T.202612190921.png', 'IDR713.T.202612190926.png']);
    assert.deepEqual(out.none, [], 'nothing matching is an empty list');
    assert.equal(out.body.toString(), 'frame 0926');
    assert.deepEqual(srv.log.slice(0, 3), ['USER anonymous', 'PASS anonymous@', 'TYPE I']);
    for (let i = 0; i < 50 && srv.log.at(-1) !== 'QUIT'; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(srv.log.at(-1), 'QUIT', 'the session is closed');
});

test('falls back to PASV, connecting to the control host, not the address PASV names', async (t) => {
    const srv = await ftpSim({files: files(), noEpsv: true});
    t.after(() => srv.close());
    const body = await withSession({host: '127.0.0.1', port: srv.port}, async (s) => {
        await s.cwd('/anon/gen/radar');
        return s.get('IDR714.T.202612190926.png');
    });
    assert.equal(body.toString(), 'other range');
    assert.ok(srv.log.includes('PASV'));
});

test('a missing file or directory rejects with the reply code; the session still closes', async (t) => {
    const srv = await ftpSim({files: files()});
    t.after(() => srv.close());
    await assert.rejects(
        withSession({host: '127.0.0.1', port: srv.port}, (s) => s.cwd('/nowhere')),
        (e) => e.code === 550
    );
    await assert.rejects(
        withSession({host: '127.0.0.1', port: srv.port}, async (s) => {
            await s.cwd('/anon/gen/radar');
            return s.get('IDR713.T.200001010000.png');
        }),
        (e) => e.code === 550
    );
});

test('a server that never answers times out; a refused connection rejects', async (t) => {
    const silent = await ftpSim({silent: true});
    t.after(() => silent.close());
    const t0 = Date.now();
    await assert.rejects(connect({host: '127.0.0.1', port: silent.port, timeoutMs: 300}), /no reply in time/);
    assert.ok(Date.now() - t0 < 3000);
    // A port with nothing listening.
    const s = net.createServer();
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const port = s.address().port;
    await new Promise((r) => s.close(r));
    await assert.rejects(connect({host: '127.0.0.1', port, timeoutMs: 1000}), (e) => e.code === 'ECONNREFUSED');
});

test('a file over the size limit is refused', async (t) => {
    const big = files();
    big.set('/anon/gen/radar/big.bin', Buffer.alloc(200 * 1024));
    const srv = await ftpSim({files: big});
    t.after(() => srv.close());
    await assert.rejects(
        withSession({host: '127.0.0.1', port: srv.port, maxBytes: 64 * 1024}, async (s) => {
            await s.cwd('/anon/gen/radar');
            return s.get('big.bin');
        }),
        /more than 65536 bytes/
    );
});

test('range: bytes from an offset, the session usable after; fewer at the end of the file', async (t) => {
    const big = files();
    const body = Buffer.alloc(300 * 1024);
    for (let i = 0; i < body.length; i++) body[i] = (i * 7) & 255;
    big.set('/anon/gen/gms/big.tif', body);
    const srv = await ftpSim({files: big});
    t.after(() => srv.close());
    const out = await withSession({host: '127.0.0.1', port: srv.port}, async (s) => {
        await s.cwd('/anon/gen/gms');
        const head = await s.range('big.tif', 0, 16384);
        const mid = await s.range('big.tif', 200000, 5000);
        const tail = await s.range('big.tif', body.length - 100, 5000);
        const names = await s.list('*.tif');
        return {head, mid, tail, names};
    });
    assert.ok(out.head.equals(body.subarray(0, 16384)));
    assert.ok(out.mid.equals(body.subarray(200000, 205000)));
    assert.ok(out.tail.equals(body.subarray(body.length - 100)), 'the last 100 bytes');
    assert.deepEqual(out.names, ['big.tif'], 'still usable');
    assert.ok(srv.log.includes('REST 200000'));
    await assert.rejects(
        withSession({host: '127.0.0.1', port: srv.port}, (s) => s.range('x', -1, 10)),
        /bad offset/
    );
});
