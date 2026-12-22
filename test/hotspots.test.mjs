import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { newAjv } from '@coda-console/protocol/validate';
import { GAP_MS, Hotspots, KEEP_MS } from '../scripts/hotspots.mjs';
import { between, counts, countStates, hottest, linuxCounts, measure, named, parsePs, parseStat, rank } from '../scripts/processes.mjs';
import { activate, deactivate } from '../main.mjs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const { operations: { list: operation } } = manifest.contributes.protocols[0];
const resultOf = newAjv().compile(operation.result);
const proc = (over = {}) => ({ name: 'busy', pid: 7, cpu: 99.5, cpuSeconds: 12, startedAt: 1_700_000_000_000, ...over });
const T = 1_800_000_000_000;

function store(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hotspots-')), clock = { at: T }, reads = [];
  const make = (more = {}) => new Hotspots({ dir, now: () => clock.at, read: async () => { reads.push(clock.at); return { from: clock.at + 5, to: clock.at + 1005, usage: 88, byCpu: [proc()], byCpuTime: [proc()] }; }, ...options, ...more });
  const hotspots = make();
  t.after(() => { hotspots.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, clock, reads, make, hotspots };
}

test('macOS: the counts and the processes are read from ps, names with spaces and days of CPU time included', () => {
  assert.deepEqual(countStates('Ss\nR\nRN\nZ\n\n'), { total: 4, runnable: 2 });
  assert.throws(() => countStates('\n'), /读不到/);
  assert.deepEqual(parsePs('94354 613:42.36 Sun Dec 20 20:24:54 2026     fseventsd       \n  12   0:01.50 Tue Dec  1 01:53:58 2026     Google Chrome He\nnoise\n'), [
    { pid: 94354, start: 'Sun Dec 20 20:24:54 2026', name: 'fseventsd', cpuSeconds: 36822.36, startedAt: Date.parse('Dec 20 2026 20:24:54') },
    { pid: 12, start: 'Tue Dec  1 01:53:58 2026', name: 'Google Chrome He', cpuSeconds: 1.5, startedAt: Date.parse('Dec 1 2026 01:53:58') }]);
  assert.equal(parsePs('1 2-03:04:05 Tue Dec  1 01:53:58 2026 x')[0].cpuSeconds, 2 * 86400 + 3 * 3600 + 4 * 60 + 5);
});

test('Linux: the counts come from /proc, and the use is what was added between two readings, by PID and start', () => {
  assert.deepEqual(linuxCounts(['1', '42', 'self', 'stat'], 'cpu 1 2\nprocs_running 5\n'), { total: 2, runnable: 5 });
  assert.deepEqual(linuxCounts(['1'], 'cpu 1 2\n'), { total: 1, runnable: null });
  const line = (pid, name, utime, stime, start) => `${pid} (${name}) R 1 1 1 0 -1 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 0 0`;
  assert.deepEqual(parseStat(line(9, 'a) (b', 30, 12, 500), 1000), { pid: 9, start: 500, name: 'a) (b', cpuSeconds: 0.42, startedAt: 1_005_000 });
  assert.equal(parseStat('garbage', 1000), null);
  const read = (...args) => parseStat(line(...args), 1000);
  const used = between([read(1, 'steady', 1000, 0, 5), read(2, 'gone', 900, 0, 5)], [read(1, 'steady', 1150, 50, 5), read(2, 'reused', 20, 0, 900)], 2);
  assert.deepEqual(used.map(p => [p.name, p.cpu, p.cpuSeconds, p.startedAt]), [['steady', 100, 12, 1_000_050], ['reused', 10, 0.2, 1_009_000]]);
  // The clock set between the readings moves the boot time, not who a process is.
  assert.equal(between([read(1, 'steady', 1000, 0, 5)], [parseStat(line(1, 'steady', 1010, 0, 5), 1001)], 1)[0].cpu.toFixed(3), '10.000');
});

test('Linux: a Node.js process, which calls itself MainThread, is named by its program, without the path; others keep their name', async () => {
  const link = async pid => { if (pid === 3) throw new Error('EACCES'); return '/opt/some where/node (deleted)'; };
  assert.equal((await named(proc({ name: 'MainThread', pid: 1 }), link)).name, 'node');
  assert.equal((await named(proc({ name: 'MainThread', pid: 3 }), link)).name, 'MainThread');
  assert.equal((await named(proc({ name: 'busy', pid: 1 }), link)).name, 'busy');
});

// A machine of one core: `work` has a process use it for so long, `idle` lets the time pass.
function world() {
  let clock = 0, idle = 0;
  const used = new Map([[1, 5000], [2, 10]]);
  return { work(pid, ms) { used.set(pid, used.get(pid) + ms / 1000); clock += ms; }, idle(ms) { idle += ms; clock += ms; },
    options: { now: () => 100 + clock, clock: () => clock, ticks: () => ({ idle, total: clock }) },
    list: () => [...used].map(([pid, cpuSeconds]) => ({ pid, start: 1, name: `p${pid}`, cpuSeconds, startedAt: 1 })) };
}

test('the processes are measured in the window of the machine: one busy only before it does not count as busy', async () => {
  const w = world();
  w.work(1, 60_000);
  const { processes, ...window } = await measure({ ...w.options, read: async () => w.list(), wait: async ms => { w.work(2, ms / 4); w.idle(ms * 3 / 4); } });
  assert.deepEqual(window, { from: 60_100, to: 61_100, usage: 25 });
  assert.deepEqual(processes.map(p => [p.pid, p.cpu]), [[1, 0], [2, 25]]);
  assert.deepEqual([rank(processes).byCpu.map(p => p.pid), rank(processes).byCpuTime.map(p => p.pid)], [[2], [1, 2]]);
});

test('what a process uses while the processes are still being read is use of the window too, never more than the machine shows', async () => {
  const w = world();
  // Each reading takes 400 ms after the counters of the processes are taken, all of it used by process 2.
  const read = async () => { const list = w.list(); w.work(2, 400); return list; };
  const { from, to, usage, processes } = await measure({ ...w.options, read, wait: async ms => w.idle(ms) });
  assert.deepEqual([from, to, usage], [100, 1900, 44.4]);
  const busy = processes.find(p => p.pid === 2).cpu;
  assert.ok(busy > 0 && busy <= usage, `${busy} ${usage}`);
});

test('the ranks are the first five of each, idle ones left out, names bounded and without control characters', () => {
  const { byCpu, byCpuTime } = rank([...Array.from({ length: 7 }, (_, i) => proc({ pid: i, cpu: i * 10, cpuSeconds: 100 - i })), proc({ pid: 50, name: `x\u001b[31m${'y'.repeat(99)}`, cpu: 0, cpuSeconds: 1000 })]);
  assert.deepEqual(byCpu.map(p => p.pid), [6, 5, 4, 3, 2]);
  assert.deepEqual(byCpuTime.map(p => p.pid), [50, 0, 1, 2, 3]);
  assert.equal(byCpuTime[0].name.length, 64);
  assert.doesNotMatch(byCpuTime[0].name, /\p{Cc}/u);
});

test('nothing is read or written until the CPU is at the threshold; then at most once a minute, over a restart too', async t => {
  const { dir, clock, reads, make, hotspots } = store(t);
  for (const usage of [null, 0, 84.9]) await hotspots.offer(usage, clock.at);
  assert.deepEqual([reads.length, existsSync(join(dir, 'hotspots.sqlite'))], [0, false]);
  await hotspots.offer(85, clock.at);
  clock.at += GAP_MS - 1;
  await hotspots.offer(100, clock.at);
  assert.equal(reads.length, 1);
  hotspots.close();
  const next = make();
  t.after(() => next.close());
  await next.offer(100, clock.at);
  assert.equal(reads.length, 1);
  clock.at += 1;
  await next.offer(100, clock.at);
  assert.equal(reads.length, 2);
  // A clock set back does not stop it.
  clock.at -= 86_400_000;
  await next.offer(100, clock.at);
  assert.equal(reads.length, 3);
});

test('the snapshots are found by time, the latest first, and answer the protocol', async t => {
  const { clock, hotspots } = store(t);
  for (let i = 0; i < 4; i++) { await hotspots.offer(90 + i, clock.at); clock.at += GAP_MS; }
  const all = hotspots.list({ from: 0 });
  assert.ok(resultOf(all), JSON.stringify(resultOf.errors));
  assert.deepEqual([all.snapshots.map(s => s.triggerUsage), all.truncated], [[93, 92, 91, 90], false]);
  assert.deepEqual(all.snapshots[0], { at: T + 3 * GAP_MS, triggerUsage: 93, from: T + 3 * GAP_MS + 5, to: T + 3 * GAP_MS + 1005, usage: 88, byCpu: [proc()], byCpuTime: [proc()] });
  assert.deepEqual(hotspots.list({ from: T + GAP_MS, to: T + 3 * GAP_MS }).snapshots.map(s => s.triggerUsage), [92, 91]);
  const cut = hotspots.list({ from: 0, limit: 2 });
  assert.deepEqual([cut.snapshots.map(s => s.triggerUsage), cut.truncated], [[93, 92], true]);
});

test('a snapshot is of its sample: found by that time though the probes ended later', async t => {
  const { clock, hotspots } = store(t);
  clock.at = T + 5_000;
  await hotspots.offer(95, T);
  assert.deepEqual(hotspots.list({ from: T, to: T + 2_000 }).snapshots.map(s => [s.at, s.from]), [[T, T + 5_005]]);
  assert.deepEqual(hotspots.list({ from: T + 1, to: T + 10_000 }).snapshots, []);
});

test('snapshots are a minute apart as they are taken, whatever the times of their samples, over a restart too', async t => {
  const { clock, reads, make, hotspots } = store(t);
  // The first sample's probes took five seconds, the next one's none: the samples are a minute apart, the snapshots would be 55 s.
  clock.at = T + 5_000;
  await hotspots.offer(95, T);
  clock.at = T + GAP_MS;
  await hotspots.offer(95, T + GAP_MS);
  assert.deepEqual(reads, [T + 5_000]);
  hotspots.close();
  const next = make();
  t.after(() => next.close());
  await next.offer(95, T + GAP_MS);
  assert.deepEqual(reads, [T + 5_000]);
  clock.at = T + 5_000 + GAP_MS;
  await next.offer(95, clock.at);
  assert.deepEqual(reads, [T + 5_000, T + 5_000 + GAP_MS]);
});

test('kept no longer than seven days and no more than the limit, whichever is first', async t => {
  const { clock, hotspots } = store(t, { keep: 3 });
  for (let i = 0; i < 5; i++) { await hotspots.offer(90 + i, clock.at); clock.at += GAP_MS; }
  assert.deepEqual(hotspots.list({ from: 0 }).snapshots.map(s => s.triggerUsage), [94, 93, 92]);
  clock.at = T + 3 * GAP_MS + KEEP_MS;
  assert.deepEqual(hotspots.list({ from: 0 }).snapshots.map(s => s.triggerUsage), [94, 93]);
  // Quiet samples delete what is too old as well.
  await hotspots.offer(10, clock.at);
  assert.equal(hotspots.db.prepare('SELECT count(*) AS n FROM snapshots').get().n, 2);
});

test('what an earlier run left is deleted when too old, though the machine is only quiet since; no file is made for that', async t => {
  const { dir, clock, make, hotspots } = store(t);
  await hotspots.offer(90, clock.at);
  hotspots.close();
  const rows = () => { const db = new DatabaseSync(join(dir, 'hotspots.sqlite')); try { return db.prepare('SELECT count(*) AS n FROM snapshots').get().n; } finally { db.close(); } };
  const next = make();
  t.after(() => next.close());
  await next.offer(10, clock.at);
  assert.equal(rows(), 1);
  clock.at += KEEP_MS + 1;
  await next.offer(10, clock.at);
  assert.equal(rows(), 0);
  const quiet = store(t);
  await quiet.hotspots.offer(10, T);
  assert.deepEqual(quiet.hotspots.list({ from: 0 }), { snapshots: [], truncated: false });
  assert.equal(existsSync(join(quiet.dir, 'hotspots.sqlite')), false);
});

test('a failed read is logged, keeps nothing and is not tried again within the minute; a close while reading writes nothing', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  let calls = 0, finish;
  const { clock, hotspots, make } = store(t, { read: async () => { calls++; throw new Error('ps 坏了'); } });
  await hotspots.offer(99, clock.at);
  clock.at += 10_000;
  await hotspots.offer(99, clock.at);
  assert.deepEqual([calls, logged.mock.callCount(), hotspots.list({ from: 0 }).snapshots], [1, 1, []]);
  assert.match(logged.mock.calls[0].arguments[0], /ps 坏了/);
  const slow = make({ read: () => new Promise(resolve => { finish = resolve; }) }), taking = slow.offer(99, T);
  slow.close();
  finish({ byCpu: [], byCpuTime: [] });
  await taking;
  assert.deepEqual(hotspots.list({ from: 0 }).snapshots, []);
});

test('the module offers each sample without waiting for the snapshot, and answers the query', async t => {
  const { hotspots } = store(t), handlers = {}, puts = [], offered = [];
  const samples = [{ seriesId: 'cpu.usage', value: 97 }];
  const coda = { plugin: {}, handle: (kind, name, fn) => { handlers[`${kind}/${name}`] = fn; return { dispose() {} }; }, put: async (...args) => { puts.push(args); throw new Error('写不了'); },
    list: async () => [], watch: async () => ({ dispose() {} }), replace: async () => [] };
  t.mock.method(console, 'error', () => {});
  await activate(coda, { sampler: { sample: async () => ({ samples, observedAt: T }) },
    hotspots: { offer: (usage, at) => { offered.push([usage, at]); return new Promise(() => {}); }, list: input => hotspots.list(input), close() { offered.push('closed'); } } });
  assert.deepEqual(await handlers['metrics/source@1/sample']({}), { samples });
  samples[0] = { seriesId: 'cpu.usage', value: null };
  await handlers['metrics/source@1/sample']({});
  assert.deepEqual(offered, [[97, T], [null, T]]);
  assert.deepEqual(puts, [[{ kind: 'machine-stats/hotspots@1', key: 'local' }, { spec: { name: '高占用进程' } }]]);
  assert.deepEqual(await handlers['machine-stats/hotspots@1/list']({ from: 0 }), { snapshots: [], truncated: false });
  deactivate();
  assert.equal(offered.at(-1), 'closed');
});

test('on this machine: the counts are read, and a program that keeps a core busy is measured, by its name only', { skip: !['darwin', 'linux'].includes(platform()) }, async t => {
  const { total, runnable } = await counts();
  assert.ok(total > 1 && Number.isInteger(runnable) && runnable >= 0, `${total} ${runnable}`);
  const child = spawn(process.execPath, ['-e', 'console.log(1); for (;;);', 'secret-argument'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, killSignal: 'SIGKILL' });
  t.after(() => child.kill('SIGKILL'));
  // Ready, or failed with the reason: it did not start (`error`), or ended first, by the time limit above at the latest.
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(([code, signal]) => { throw new Error(`子进程还没就绪就结束了：${signal ?? code}`); })]);
  // Looked for among all of them, not the first five: what else the machine is busy with is not this test's.
  const { from, to, usage, processes } = await measure(), found = processes.find(p => p.pid === child.pid);
  assert.ok(to > from && usage > 0 && usage <= 100, `${from} ${to} ${usage}`);
  assert.ok(found?.cpu > 0, JSON.stringify(found));
  const [shown] = rank([found]).byCpu, { name } = platform() === 'linux' ? await named(shown) : shown;
  assert.equal(name, basename(process.execPath));
  assert.doesNotMatch(JSON.stringify({ ...shown, name }), /secret-argument|\//);
  assert.ok(Math.abs(shown.startedAt - Date.now()) < 60_000, JSON.stringify(shown));
});

test('on this machine: a snapshot answers the protocol', { skip: !['darwin', 'linux'].includes(platform()) }, async t => {
  const { clock, hotspots } = store(t, { read: hottest });
  await hotspots.offer(99, clock.at);
  const found = hotspots.list({ from: 0 });
  assert.equal(found.snapshots.length, 1);
  assert.ok(resultOf(found), JSON.stringify(resultOf.errors));
  assert.ok(found.snapshots[0].byCpuTime.length > 0);
});
