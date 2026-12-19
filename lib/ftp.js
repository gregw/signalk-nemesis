'use strict';
/*
 * A minimal anonymous FTP client: log in, list a directory with a pattern (NLST), fetch a
 * file (RETR), quit. Only what the Bureau of Meteorology's anonymous service needs
 * (ftp.bom.gov.au, /anon/gen/radar): Node's fetch has no ftp: scheme ("unknown scheme",
 * checked 2026-12-19 on Node 22.22.2 and 24.21.0).
 *
 * The protocol is RFC 959, with RFC 2428 EPSV for the data connection (PASV if the server
 * refuses EPSV, connecting to the control host, not the address PASV names, which can be
 * a private one behind NAT). Checked 2026-12-19 against ftp.bom.gov.au (vsftpd): a
 * multi-line 220 greeting, USER anonymous then PASS, NLST with a wildcard pattern
 * ('NLST IDR713.T.*' gives just that radar's frames), 150 then 226 around each transfer.
 *
 * Every step has a deadline and every transfer a size limit, so a stalled or hostile
 * server can neither hang the plugin nor fill memory. Errors reject; nothing throws
 * synchronously.
 */
const net = require('node:net');

const DEFAULT_TIMEOUT_MS = 20e3;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;

class FtpError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code; // the FTP reply code, when there was one
    }
}

/**
 * Open a logged-in session. Resolves to {list(pattern), get(name), cwd(dir), close()}.
 * opts: {host, port = 21, timeoutMs, maxBytes, user = 'anonymous', pass = 'anonymous@'}.
 */
function connect(opts) {
    const host = opts.host;
    const port = opts.port || 21;
    const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
    const maxBytes = opts.maxBytes || DEFAULT_MAX_BYTES;
    return new Promise((resolve, reject) => {
        const sock = net.connect({host, port});
        let buf = '';
        let lines = []; // the lines of a multi-line reply so far
        const waiting = []; // {resolve, reject, timer} for each reply expected, in order
        const ready = []; // replies that arrived before anyone waited
        let dead = null;

        function fail(e) {
            if (dead) return;
            dead = e;
            for (const w of waiting.splice(0)) {
                clearTimeout(w.timer);
                w.reject(e);
            }
            sock.destroy();
        }
        sock.setNoDelay(true);
        sock.on('error', (e) => fail(e));
        sock.on('close', () => fail(new FtpError('connection closed')));
        sock.on('data', (d) => {
            buf += d.toString('latin1');
            if (buf.length > 64 * 1024) return fail(new FtpError('reply too long'));
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl).replace(/\r$/, '');
                buf = buf.slice(nl + 1);
                lines.push(line);
                // A reply ends on a line of its code and a space (RFC 959 4.2): a first line
                // "ddd-" opens a multi-line one, closed by "ddd ".
                const first = /^(\d{3})([- ]?)/.exec(lines[0]);
                if (!first) {
                    lines = [];
                    continue;
                }
                const end = first[2] !== '-' || (lines.length > 1 && new RegExp('^' + first[1] + '(?: |$)').test(line));
                if (!end) continue;
                const reply = {code: Number(first[1]), text: lines.join('\n')};
                lines = [];
                const w = waiting.shift();
                if (w) {
                    clearTimeout(w.timer);
                    w.resolve(reply);
                } else ready.push(reply);
            }
        });

        function reply() {
            if (dead) return Promise.reject(dead);
            if (ready.length) return Promise.resolve(ready.shift());
            return new Promise((res, rej) => {
                const w = {resolve: res, reject: rej};
                w.timer = setTimeout(() => fail(new FtpError('no reply in time')), timeoutMs);
                waiting.push(w);
            });
        }
        async function cmd(line, ok) {
            if (dead) throw dead;
            sock.write(line + '\r\n');
            const r = await reply();
            if (ok && !ok(r.code)) throw new FtpError(`${line.split(' ')[0]}: ${r.text.split('\n').pop()}`, r.code);
            return r;
        }
        const is =
            (...codes) =>
            (c) =>
                codes.includes(c);

        /** A passive data connection: EPSV, else PASV to the control host. */
        async function dataSocket() {
            let dport;
            const e = await cmd('EPSV');
            const m = e.code === 229 && /\(\|\|\|(\d+)\|\)/.exec(e.text);
            if (m) dport = Number(m[1]);
            else {
                const p = await cmd('PASV', is(227));
                const n = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(p.text);
                if (!n) throw new FtpError('PASV: no address');
                dport = Number(n[5]) * 256 + Number(n[6]);
            }
            return net.connect({host, port: dport});
        }

        /**
         * Run a transfer command; resolves with the bytes received. With limit, stops once
         * that many have come (closing the data connection: the server then answers 426).
         */
        async function transfer(line, limit = Infinity) {
            const ds = await dataSocket();
            const chunks = [];
            let size = 0;
            let cut = false;
            const got = new Promise((res, rej) => {
                const timer = setTimeout(() => {
                    ds.destroy();
                    rej(new FtpError('transfer took too long'));
                }, timeoutMs);
                ds.on('data', (c) => {
                    if (cut) return;
                    size += c.length;
                    if (size >= limit) {
                        chunks.push(c.subarray(0, c.length - (size - limit)));
                        cut = true;
                        clearTimeout(timer);
                        ds.destroy();
                        res();
                    } else if (size > maxBytes) {
                        clearTimeout(timer);
                        ds.destroy();
                        rej(new FtpError(`more than ${maxBytes} bytes`));
                    } else chunks.push(c);
                });
                ds.on('error', (err) => {
                    clearTimeout(timer);
                    rej(err);
                });
                ds.on('end', () => {
                    clearTimeout(timer);
                    res();
                });
            });
            got.catch(() => {}); // awaited below; a failed start must not leave it unhandled
            let start;
            try {
                start = await cmd(line);
            } catch (e) {
                ds.destroy();
                throw e;
            }
            if (start.code !== 125 && start.code !== 150) {
                ds.destroy();
                // 450/550 on NLST: nothing matches the pattern (vsftpd sends 226 and an empty
                // list instead; others refuse).
                throw new FtpError(`${line.split(' ')[0]}: ${start.text.split('\n').pop()}`, start.code);
            }
            await got;
            const done = await reply();
            // Cut short: 426 (connection closed) or 451, or 226 when the whole file had come.
            if (cut && (done.code === 426 || done.code === 451)) return Buffer.concat(chunks);
            if (done.code !== 226 && done.code !== 250)
                throw new FtpError(`${line.split(' ')[0]}: ${done.text.split('\n').pop()}`, done.code);
            return Buffer.concat(chunks);
        }

        const session = {
            cwd: (dir) => cmd('CWD ' + dir, is(250)).then(() => undefined),
            /** Names matching pattern in the current directory ([] when none match). */
            async list(pattern) {
                try {
                    const b = await transfer('NLST ' + pattern);
                    return b
                        .toString('latin1')
                        .split(/\r?\n/)
                        .map((s) => s.trim().replace(/^.*\//, ''))
                        .filter(Boolean);
                } catch (e) {
                    if (e.code === 450 || e.code === 550) return [];
                    throw e;
                }
            },
            get: (name) => transfer('RETR ' + name),
            /**
             * length bytes of a file from offset (REST then RETR, cut short): fewer at its end.
             * Checked 2026-12-19 on ftp.bom.gov.au: "350 Restart position accepted", then 150,
             * the bytes from there, and 426 once the data connection is closed early.
             */
            async range(name, offset, length) {
                if (!(Number.isInteger(offset) && offset >= 0 && Number.isInteger(length) && length > 0))
                    throw new FtpError('range: bad offset or length');
                if (length > maxBytes) throw new FtpError(`more than ${maxBytes} bytes`);
                await cmd('REST ' + offset, is(350));
                return transfer('RETR ' + name, length);
            },
            close() {
                if (dead) return;
                try {
                    sock.write('QUIT\r\n');
                } catch (e) {
                    // closing anyway
                }
                sock.end();
                setTimeout(() => sock.destroy(), 1000).unref?.();
                dead = new FtpError('closed');
            }
        };

        (async () => {
            const hello = await reply();
            if (hello.code !== 220) throw new FtpError('greeting: ' + hello.text.split('\n').pop(), hello.code);
            const u = await cmd('USER ' + (opts.user || 'anonymous'), is(230, 331));
            if (u.code === 331) await cmd('PASS ' + (opts.pass || 'anonymous@'), is(230, 202));
            await cmd('TYPE I', is(200));
            return session;
        })().then(resolve, (e) => {
            fail(e);
            reject(e);
        });
    });
}

/** Open a session, run fn(session), always close it. */
async function withSession(opts, fn) {
    const s = await connect(opts);
    try {
        return await fn(s);
    } finally {
        s.close();
    }
}

module.exports = {connect, withSession, FtpError};
