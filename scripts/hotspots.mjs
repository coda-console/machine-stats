// The snapshots of the processes that used the most CPU, taken when a sample finds the CPU busy: at most one a minute, kept 7 days
// and 2000 at most, in `hotspots.sqlite` of the plugin's state directory. There is no timer: `offer` is called with each sample.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hottest } from './processes.mjs';

export const THRESHOLD = 85, GAP_MS = 60_000, KEEP_MS = 7 * 86_400_000, KEEP = 2000;
const PRUNE_MS = 3_600_000;

export class Hotspots {
  constructor({ dir, read = hottest, now = Date.now, keep = KEEP }) {
    Object.assign(this, { dir, read, now, keep });
    this.running = null; this.prunedAt = null;
  }
  get #file() { return join(this.dir, 'hotspots.sqlite'); }
  // `at` is the time of the sample a snapshot belongs to, which it is found by; `taken` is when it was taken, which they are spaced by.
  // Made by the first snapshot: a machine never busy has no file.
  #open() {
    if (this.db) return this.db;
    mkdirSync(this.dir, { recursive: true });
    const db = new DatabaseSync(this.#file);
    try {
      db.exec('PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS snapshots (at INTEGER PRIMARY KEY, taken INTEGER NOT NULL, data TEXT NOT NULL)');
    } catch (error) { db.close(); throw error; }
    return this.db = db;
  }
  #prune(db) {
    this.prunedAt = this.now();
    db.prepare('DELETE FROM snapshots WHERE at < ?').run(this.prunedAt - KEEP_MS);
    db.prepare('DELETE FROM snapshots WHERE at NOT IN (SELECT at FROM snapshots ORDER BY at DESC LIMIT ?)').run(this.keep);
  }
  // What is too old goes once an hour, a file left by an earlier run's included, however quiet the machine is.
  #tidy() {
    if (this.prunedAt !== null && this.now() - this.prunedAt < PRUNE_MS) return;
    if (this.db || existsSync(this.#file)) this.#prune(this.#open()); else this.prunedAt = this.now();
  }
  // `usage`: the CPU's usage a sample read, null when it did not; `at`: the time that sample gives its readings, so that a snapshot is
  // found by the time of the reading it belongs to, however long the sample's other probes took. The snapshot is taken beside the sample, which does not wait for it;
  // the promise is of its end, for the tests. It never throws.
  offer(usage, at) {
    if (this.closed || this.running) return this.running ?? Promise.resolve();
    return this.running = this.#take(usage, at).catch(error => console.error(`机器负载：记录高占用进程失败：${error?.message ?? error}`)).finally(() => { this.running = null; });
  }
  async #take(usage, at) {
    this.#tidy();
    if (!(usage >= THRESHOLD)) return;
    // Tried once a minute whether it works or not; the last one kept counts over a restart too. A clock set back does not hold it.
    this.last ??= this.#open().prepare('SELECT max(taken) AS taken FROM snapshots').get().taken;
    const taken = this.now();
    if (this.last !== null && taken >= this.last && taken - this.last < GAP_MS) return;
    this.last = taken;
    const found = await this.read();
    if (this.closed) return;
    const db = this.#open();
    db.prepare('INSERT OR REPLACE INTO snapshots (at, taken, data) VALUES (?, ?, ?)').run(at, taken, JSON.stringify({ triggerUsage: Number(usage.toFixed(1)), ...found }));
    this.#prune(db);
  }
  // The snapshots whose sample is of [from, to), the latest first: `{ snapshots, truncated }`, truncated when there are more than `limit`.
  list({ from, to = this.now() + 1, limit = 20 }) {
    if (!this.db && !existsSync(this.#file)) return { snapshots: [], truncated: false };
    const rows = this.#open().prepare('SELECT at, data FROM snapshots WHERE at >= ? AND at < ? ORDER BY at DESC LIMIT ?').all(Math.max(from, this.now() - KEEP_MS), to, limit + 1);
    return { snapshots: rows.slice(0, limit).map(({ at, data }) => ({ at, ...JSON.parse(data) })), truncated: rows.length > limit };
  }
  close() { this.closed = true; this.db?.close(); this.db = null; }
}
