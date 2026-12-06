'use strict';
/*
 * IRC TCFs from the CYCA results, set automatically once a race is picked: each boat whose
 * TCF is still 1.000 (never set) gets its result's TCF; TCFs set by hand are kept. Results
 * may not list TCFs yet (before the start), so it tries again every retryMs until they do,
 * then stops for that race. Done is remembered per race (isDone/markDone, persisted by the
 * caller), so a restart does not undo a TCF reset to 1.000 by hand afterwards.
 * Never throws; one attempt at a time; a newer race selection cancels an older attempt.
 */

class AutoTcfs {
    /**
     * @param {object} o
     * @param {() => Promise<{rows?: Array<{ids: string[], tcf: number}>, error?: string}>} o.getTcfs
     * @param {(tcfs: object) => Promise<void>} o.apply sets {id: tcf}
     * @param {(id: string) => number} o.tcfOf
     * @param {(raceId: number) => boolean} o.isDone
     * @param {(raceId: number) => Promise<void>} o.markDone
     * @param {number} [o.retryMs=600000]
     * @param {() => number} [o.clock]
     * @param {(e: Error) => void} [o.onError]
     */
    constructor({getTcfs, apply, tcfOf, isDone, markDone, retryMs = 600e3, clock = Date.now, onError = () => {}}) {
        Object.assign(this, {getTcfs, apply, tcfOf, isDone, markDone, retryMs, clock, onError});
        this.raceId = null;
        this.gen = 0;
        this.timer = null;
        this.status = null; // {state: 'waiting'|'done', error?, nextT?, set?, t}
        this.running = null; // promise of the attempt in flight (tests)
    }

    setRace(raceId) {
        this._cancel();
        this.raceId = Number.isInteger(raceId) ? raceId : null;
        this.status = null;
        if (this.raceId === null) return;
        if (this.isDone(this.raceId)) {
            this.status = {state: 'done', t: null};
            return;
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
                r = await this.getTcfs();
            } catch (e) {
                r = {error: String((e && e.message) || e)};
            }
            if (gen !== this.gen) return;
            if (!r || r.error || !Array.isArray(r.rows) || !r.rows.length) {
                const nextT = this.clock() + this.retryMs;
                this.status = {
                    state: 'waiting',
                    error: (r && r.error) || 'no TCFs in the results yet',
                    nextT,
                    t: this.clock()
                };
                this.timer = setTimeout(() => {
                    this.timer = null;
                    if (gen === this.gen) this.running = this._run(gen);
                }, this.retryMs);
                this.timer.unref?.();
                return;
            }
            const tcfs = {};
            for (const row of r.rows) {
                for (const id of row.ids || []) if (this.tcfOf(id) === 1 && row.tcf !== 1) tcfs[id] = row.tcf;
            }
            if (Object.keys(tcfs).length) await this.apply(tcfs);
            if (gen !== this.gen) return;
            await this.markDone(raceId);
            this.status = {state: 'done', set: Object.keys(tcfs).length, t: this.clock()};
        } catch (e) {
            this.onError(e);
        }
    }
}

module.exports = {AutoTcfs};
