'use strict';
/*
 * A small FTP server for tests, behaving as ftp.bom.gov.au did (vsftpd, checked
 * 2026-12-19): a multi-line 220 greeting, USER anonymous then PASS, TYPE I, CWD, EPSV (or
 * PASV), NLST with a * wildcard (an empty list and 226 when nothing matches), RETR, QUIT.
 * Files are a Map of absolute path -> Buffer, read on each command, so a test can add
 * frames as they "arrive".
 *
 * opts: {files, noEpsv (refuse EPSV, as some servers do), silent (accept connections and
 * never answer), gate (async (verb) => ..., waited for before each command is answered: a slow
 * service)}. Returns {port, files, log (commands received), close()}.
 */
const net = require('node:net');

function globRe(pattern) {
    return new RegExp(
        '^' +
            pattern
                .replace(/[.+^${}()|[\]\\]/g, '\\$&')
                .replace(/\*/g, '.*')
                .replace(/\?/g, '.') +
            '$'
    );
}

async function ftpSim(opts = {}) {
    const files = opts.files || new Map();
    const log = [];
    const sockets = new Set();
    const server = net.createServer((c) => {
        sockets.add(c);
        c.on('close', () => sockets.delete(c));
        c.on('error', () => {});
        if (opts.silent) return;
        let cwd = '/';
        let pasv = null; // a listening data server and the next data socket
        let rest = 0; // REST offset for the next RETR
        const say = (s) => c.write(s + '\r\n');
        say('220-Welcome to the test FTP service.\r\n220-\r\n220 ');
        let buf = '';
        c.on('data', async (d) => {
            buf += d.toString('latin1');
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, nl).replace(/\r$/, '');
                buf = buf.slice(nl + 1);
                await handle(line);
            }
        });
        function openData() {
            return new Promise((resolve) => {
                const mine = {port: 0, sock: null, waiter: null};
                const ds = net.createServer((sock) => {
                    sockets.add(sock);
                    sock.on('close', () => sockets.delete(sock));
                    sock.on('error', () => {});
                    mine.sock = sock;
                    if (mine.waiter) mine.waiter(sock);
                    ds.close();
                });
                ds.listen(0, '127.0.0.1', () => {
                    mine.port = ds.address().port;
                    pasv = mine;
                    resolve(mine.port);
                });
            });
        }
        function dataSock() {
            if (!pasv) return Promise.resolve(null);
            const p = pasv;
            pasv = null;
            return p.sock ? Promise.resolve(p.sock) : new Promise((r) => (p.waiter = r));
        }
        const abs = (name) => (name.startsWith('/') ? name : (cwd === '/' ? '' : cwd) + '/' + name);
        async function handle(line) {
            const sp = line.indexOf(' ');
            const verb = (sp < 0 ? line : line.slice(0, sp)).toUpperCase();
            const arg = sp < 0 ? '' : line.slice(sp + 1);
            log.push(line);
            if (opts.gate) await opts.gate(verb);
            switch (verb) {
                case 'USER':
                    return say('331 Please specify the password.');
                case 'PASS':
                    return say('230 Login successful.');
                case 'TYPE':
                    return say('200 Switching to Binary mode.');
                case 'CWD': {
                    const dir = abs(arg).replace(/\/$/, '');
                    if (![...files.keys()].some((f) => f.startsWith(dir + '/')))
                        return say('550 Failed to change directory.');
                    cwd = dir;
                    return say('250 Directory successfully changed.');
                }
                case 'EPSV':
                    if (opts.noEpsv) return say('500 Unknown command.');
                    return say(`229 Entering Extended Passive Mode (|||${await openData()}|).`);
                case 'PASV': {
                    const port = await openData();
                    // An address that is not ours, as behind NAT: the client must use its own.
                    return say(`227 Entering Passive Mode (10,9,8,7,${port >> 8},${port & 255}).`);
                }
                case 'NLST': {
                    const re = globRe(arg || '*');
                    const names = [...files.keys()]
                        .filter((f) => f.startsWith(cwd + '/') && !f.slice(cwd.length + 1).includes('/'))
                        .map((f) => f.slice(cwd.length + 1))
                        .filter((n) => re.test(n))
                        .sort();
                    say('150 Here comes the directory listing.');
                    const ds = await dataSock();
                    if (!ds) return say('425 Use PORT or PASV first.');
                    ds.end(names.map((n) => n + '\r\n').join(''));
                    ds.on('close', () => say('226 Directory send OK.'));
                    return;
                }
                case 'RETR': {
                    const f = files.get(abs(arg));
                    if (!f) {
                        await dataSock().then((ds) => ds && ds.destroy());
                        return say('550 Failed to open file.');
                    }
                    say(`150 Opening BINARY mode data connection for ${arg} (${f.length} bytes).`);
                    const ds = await dataSock();
                    const from = rest;
                    rest = 0;
                    if (opts.onRetr) opts.onRetr(arg, from);
                    // As vsftpd: the client closing early is answered 426.
                    let whole = false;
                    ds.end(f.subarray(from), () => (whole = true));
                    ds.on('close', () => say(whole ? '226 Transfer complete.' : '426 Failure writing network stream.'));
                    return;
                }
                case 'REST': {
                    const n = Number(arg);
                    if (!Number.isInteger(n) || n < 0) return say('554 Invalid REST parameter.');
                    rest = n;
                    return say(`350 Restart position accepted (${n}).`);
                }
                case 'QUIT':
                    say('221 Goodbye.');
                    return c.end();
                default:
                    return say('500 Unknown command.');
            }
        }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return {
        port: server.address().port,
        files,
        log,
        close() {
            for (const s of sockets) s.destroy();
            return new Promise((r) => server.close(() => r()));
        }
    };
}

module.exports = {ftpSim};
