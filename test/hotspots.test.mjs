import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { newAjv } from '@coda-console/protocol/validate';
import { GAP_MS, Hotspots, KEEP_MS } from '../scripts/hotspots.mjs';
import { between, counts, countStates, hottest, linuxCounts, named, parsePs, parseStat, rank } from '../scripts/processes.mjs';
import { activate, deactivate } from '../main.mjs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const { operations: { list: operation } } = manifest.contributes.protocols[0];
const resultOf = newAjv().compile(operation.result);
const proc = (over = {}) => ({ name: 'busy', pid: 7, cpu: 99.5, cpuSeconds: 12, startedAt: 1_700_000_000_000, ...over });
const T = 1_800_000_000_000;

function store(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hotspots-')), clock = { at: T }, reads = [];
  const make = (more = {}) => new Hotspots({ dir, now: () => clock.at, read: async () => { reads.push(clock.at); return { byCpu: [proc()], byCpuTime: [proc()] }; }, ...options, ...more });
  const hotspots = make();
  t.after(() => { hotspots.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, clock, reads, make, hotspots };
}

test('macOS: the counts and the processes are read from ps, names with spaces and days of CPU time included', () => {
  assert.deepEqual(countStates('Ss\nR\nRN\nZ\n\n'), { total: 4, runnable: 2 });
  assert.throws(() => countStates('\n'), /读不到/);
  assert.deepEqual(parsePs('94354 104.2 613:42.36 Sun Dec 20 20:24:54 2026     fseventsd       \n  12   0.5   0:01.50 Tue Dec  1 01:53:58 2026     Google Chrome He\nnoise\n'), [
    { pid: 94354, name: 'fseventsd', cpu: 104.2, cpuSeconds: 36822.36, startedAt: Date.parse('Dec 20 2026 20:24:54') },
    { pid: 12, name: 'Google Chrome He', cpu: 0.5, cpuSeconds: 1.5, startedAt: Date.parse('Dec 1 2026 01:53:58') }]);
  assert.equal(parsePs('1 0.0 2-03:04:05 Tue Dec  1 01:53:58 2026 x')[0].cpuSeconds, 2 * 86400 + 3 * 3600 + 4 * 60 + 5);
});

test('Linux: the counts come from /proc, and the use is what was added between two readings, by PID and start', () => {
  assert.deepEqual(linuxCounts(['1', '42', 'self', 'stat'], 'cpu 1 2\nprocs_running 5\n'), { total: 2, runnable: 5 });
  assert.deepEqual(linuxCounts(['1'], 'cpu 1 2\n'), { total: 1, runnable: null });
  const line = (pid, name, utime, stime, start) => `${pid} (${name}) R 1 1 1 0 -1 0 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 ${start} 0 0`;
  assert.deepEqual(parseStat(line(9, 'a) (b', 30, 12, 500)), { pid: 9, name: 'a) (b', ticks: 42, start: 500 });
  assert.equal(parseStat('garbage'), null);
  const before = [parseStat(line(1, 'steady', 1000, 0, 5)), parseStat(line(2, 'gone', 900, 0, 5))];
  const after = [parseStat(line(1, 'steady', 1150, 50, 5)), parseStat(line(2, 'reused', 20, 0, 900))];
  assert.deepEqual(between(before, after, 2, 1000), [
    { pid: 1, name: 'steady', cpu: 100, cpuSeconds: 12, startedAt: 1_000_050 },
    { pid: 2, name: 'reused', cpu: 10, cpuSeconds: 0.2, startedAt: 1_009_000 }]);
});

test('Linux: a Node.js process, which calls itself MainThread, is named by its program, without the path; others keep their name', async () => {
  const link = async pid => { if (pid === 3) throw new Error('EACCES'); return '/opt/some where/node (deleted)'; };
  assert.equal((await named(proc({ name: 'MainThread', pid: 1 }), link)).name, 'node');
  assert.equal((await named(proc({ name: 'MainThread', pid: 3 }), link)).name, 'MainThread');
  assert.equal((await named(proc({ name: 'busy', pid: 1 }), link)).name, 'busy');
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
  for (const usage of [null, 0, 84.9]) await hotspots.offer(usage);
  assert.deepEqual([reads.length, existsSync(join(dir, 'hotspots.sqlite'))], [0, false]);
  await hotspots.offer(85);
  clock.at += GAP_MS - 1;
  await hotspots.offer(100);
  assert.equal(reads.length, 1);
  hotspots.close();
  const next = make();
  t.after(() => next.close());
  await next.offer(100);
  assert.equal(reads.length, 1);
  clock.at += 1;
  await next.offer(100);
  assert.equal(reads.length, 2);
  // A clock set back does not stop it.
  clock.at -= 86_400_000;
  await next.offer(100);
  assert.equal(reads.length, 3);
});

test('the snapshots are found by time, the latest first, and answer the protocol', async t => {
  const { clock, hotspots } = store(t);
  for (let i = 0; i < 4; i++) { await hotspots.offer(90 + i); clock.at += GAP_MS; }
  const all = hotspots.list({ from: 0 });
  assert.ok(resultOf(all), JSON.stringify(resultOf.errors));
  assert.deepEqual([all.snapshots.map(s => s.usage), all.truncated], [[93, 92, 91, 90], false]);
  assert.deepEqual(all.snapshots[0].byCpu, [proc()]);
  assert.deepEqual(hotspots.list({ from: T + GAP_MS, to: T + 3 * GAP_MS }).snapshots.map(s => s.usage), [92, 91]);
  const cut = hotspots.list({ from: 0, limit: 2 });
  assert.deepEqual([cut.snapshots.map(s => s.usage), cut.truncated], [[93, 92], true]);
});

test('kept no longer than seven days and no more than the limit, whichever is first', async t => {
  const { clock, hotspots } = store(t, { keep: 3 });
  for (let i = 0; i < 5; i++) { await hotspots.offer(90 + i); clock.at += GAP_MS; }
  assert.deepEqual(hotspots.list({ from: 0 }).snapshots.map(s => s.usage), [94, 93, 92]);
  clock.at = T + 3 * GAP_MS + KEEP_MS;
  assert.deepEqual(hotspots.list({ from: 0 }).snapshots.map(s => s.usage), [94, 93]);
  // Quiet samples delete what is too old as well.
  await hotspots.offer(10);
  assert.equal(hotspots.db.prepare('SELECT count(*) AS n FROM snapshots').get().n, 2);
});

test('a failed read is logged, keeps nothing and is not tried again within the minute; a close while reading writes nothing', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  let calls = 0, finish;
  const { clock, hotspots, make } = store(t, { read: async () => { calls++; throw new Error('ps 坏了'); } });
  await hotspots.offer(99);
  clock.at += 10_000;
  await hotspots.offer(99);
  assert.deepEqual([calls, logged.mock.callCount(), hotspots.list({ from: 0 }).snapshots], [1, 1, []]);
  assert.match(logged.mock.calls[0].arguments[0], /ps 坏了/);
  const slow = make({ read: () => new Promise(resolve => { finish = resolve; }) }), taking = slow.offer(99);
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
    hotspots: { offer: usage => { offered.push(usage); return new Promise(() => {}); }, list: input => hotspots.list(input), close() { offered.push('closed'); } } });
  assert.deepEqual(await handlers['metrics/source@1/sample']({}), { samples });
  samples[0] = { seriesId: 'cpu.usage', value: null };
  await handlers['metrics/source@1/sample']({});
  assert.deepEqual(offered, [97, null]);
  assert.deepEqual(puts, [[{ kind: 'machine-stats/hotspots@1', key: 'local' }, { spec: { name: '高占用进程' } }]]);
  assert.deepEqual(await handlers['machine-stats/hotspots@1/list']({ from: 0 }), { snapshots: [], truncated: false });
  deactivate();
  assert.equal(offered.at(-1), 'closed');
});

test('on this machine: the counts are read, and a program that keeps a core busy is among the busiest, by its name only', { skip: !['darwin', 'linux'].includes(platform()) }, async t => {
  const { total, runnable } = await counts();
  assert.ok(total > 1 && Number.isInteger(runnable) && runnable >= 0, `${total} ${runnable}`);
  const child = spawn(process.execPath, ['-e', 'for (;;);', 'secret-argument'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  // Other work of the machine can use more: the busy one is looked for by its time, which only grows, among what is read.
  let found;
  for (let i = 0; i < 20 && !found; i++) {
    await new Promise(resolve => setTimeout(resolve, 500));
    const { byCpu, byCpuTime } = await hottest();
    assert.ok(byCpu.length && byCpuTime.length);
    assert.doesNotMatch(JSON.stringify([byCpu, byCpuTime]), /secret-argument|\//);
    found = byCpu.find(p => p.pid === child.pid);
  }
  assert.ok(found, '跑满一个核的进程没有出现在占用最多的里');
  assert.equal(found.name, basename(process.execPath));
  assert.ok(found.cpu > 20 && Math.abs(found.startedAt - Date.now()) < 60_000, JSON.stringify(found));
});
