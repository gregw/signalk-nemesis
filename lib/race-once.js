'use strict';
/*
 * Something about the selected race that does not change while it is sailed (its divisions,
 * the boats' designs): read once per race, tried again every retryMs until it is there, and
 * kept in a file, to survive a restart offshore without a connection.
 */
const {JsonStore} = require('./persist');

class RaceOnce {
    /**
     * @param {object} o
     * @param {string} o.dataDir
     * @param {string} o.file
     * @param {(raceId: number) => Promise<object>} o.read resolves {ok: true, ...} or {ok: false, error}
     * @param {(raceId: number, answer: object) => object} o.pack an answer to the stored record
     * @param {(record: object) => object|null} o.parse a stored record to what get() gives, with
     *   its raceId; null when unusable
     * @param {number} [o.maxAgeMs] a kept record older than this (its t) is used, and read again
     * @param {number} [o.retryMs]
     * @param {(e: Error) => void} [o.onError]
     */
    constructor({
        dataDir,
        file,
        read,
        pack,
        parse,
        maxAgeMs = Infinity,
        retryMs = 600e3,
        clock = Date.now,
        onError = () => {}
    }) {
        Object.assign(this, {read, pack, parse, maxAgeMs, retryMs, clock, onError});
        this.store = new JsonStore(dataDir, file, onError);
        this.saved = parse(this.store.load(null));
        this.data = null;
        this.raceId = null;
        this.status = null; // {state: 'waiting', error, nextT, t} | {state: 'done', t}
        this.gen = 0;
        this.timer = null;
        this.running = null; // promise of the attempt in flight (tests)
    }

    /** The selected race's data, or null until known. */
    get() {
        return this.data;
    }

    setRace(raceId) {
        this._cancel();
        this.raceId = Number.isInteger(raceId) ? raceId : null;
        this.data = null;
        this.status = null;
        if (this.raceId === null) return;
        if (this.saved && this.saved.raceId === this.raceId) {
            this.data = this.saved;
            this.status = {state: 'done', t: null};
            if (this.maxAgeMs === Infinity || this.clock() - this.saved.t < this.maxAgeMs) return;
        }
        this.running = this._run(this.gen);
    }

    stop() {
        this._cancel();
    }

    toJSON() {
        return this.status;
    }

    _cancel() {
        this.gen++;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
    }

    async _run(gen) {
        const raceId = this.raceId;
        try {
            let r;
            try {
                r = await this.read(raceId);
            } catch (e) {
                r = {ok: false, error: String((e && e.message) || e)};
            }
            if (gen !== this.gen) return;
            if (!r || !r.ok) {
                const nextT = this.clock() + this.retryMs;
                this.status = {state: 'waiting', error: (r && r.error) || 'no answer', nextT, t: this.clock()};
                this.timer = setTimeout(() => {
                    this.timer = null;
                    if (gen === this.gen) this.running = this._run(gen);
                }, this.retryMs);
                this.timer.unref?.();
                return;
            }
            const record = this.pack(raceId, r);
            this.data = this.saved = this.parse(record);
            this.status = {state: 'done', t: this.clock()};
            await this.store.save(record);
        } catch (e) {
            this.onError(e);
        }
    }
}

module.exports = {RaceOnce};
