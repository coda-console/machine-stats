import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hostname, platform, tmpdir } from 'node:os';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { diskCounters, kernelName, limited, parseDf, linuxDiskCounters, linuxGpus, linuxGpuProbe, pciAddress } from '../scripts/collect.mjs';
import { createSampler, parseNetstat, parseProcNetDev } from '../scripts/observe.mjs';
import { activate, deactivate } from '../main.mjs';

const ID = '0F8FAD5B-D9CB-469F-A165-70867728950E', KEY = ID.toLowerCase(), OTHER = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const GB = 1e9;

// metrics/source@1's sample, as the contract holds it: nothing else, every field in its range.
function sampleProblem(s) {
  const allowed = ['seriesId', 'name', 'unit', 'kind', 'observedAt', 'value', 'quality', 'group', 'error', 'overview', 'resetToken', 'reset'];
  const length = (v, min, max) => typeof v === 'string' && v.length >= min && v.length <= max;
  for (const key of Object.keys(s)) if (!allowed.includes(key) || s[key] === undefined || (s[key] === null && key !== 'value')) return `field ${key}`;
  if (!length(s.seriesId, 1, 128) || !length(s.name, 1, 128) || !length(s.unit, 0, 32)) return 'strings';
  if (!['gauge', 'counter', 'delta'].includes(s.kind) || !['ok', 'error', 'unsupported'].includes(s.quality)) return 'enums';
  if (!Number.isInteger(s.observedAt) || s.observedAt < 0) return 'observedAt';
  if (s.value !== null && !Number.isFinite(s.value)) return 'value';
  if (s.quality === 'ok' ? s.value === null : s.value !== null) return 'value against quality';
  if ('group' in s && !length(s.group, 1, 64)) return 'group';
  if ('error' in s && (s.quality === 'ok' || !length(s.error, 1, 500))) return 'error';
  if ('overview' in s && typeof s.overview !== 'boolean') return 'overview';
  if ('resetToken' in s && (s.kind !== 'counter' || !length(s.resetToken, 1, 128))) return 'resetToken';
  if ('reset' in s && typeof s.reset !== 'boolean') return 'reset';
  return null;
}
// The sampler also tells the time of the batch to the module, which answers only `samples`.
function resultProblem({ samples }) {
  const result = { samples };
  if (Object.keys(result).join() !== 'samples' || !Array.isArray(result.samples) || result.samples.length > 500) return 'shape';
  return result.samples.map(sampleProblem).find(Boolean) ?? null;
}

// A machine as the probes give it, each probe replaceable; `ticks` makes the CPU's cumulative ticks advance by what is given.
function probes(over = {}) {
  let ticks = { idle: 0, total: 0 };
  return {
    cpu: () => { const now = ticks; ticks = { idle: now.idle + 25, total: now.total + 100 }; return now; },
    memory: async () => ({ total: 32 * GB, available: 8 * GB, swap: GB, swapTotal: 4 * GB }),
    volumes: async () => [{ id: 'abc', device: 'disk3s5', name: 'Data', total: 1e12, available: 4e11, stores: ['disk0s2'] }],
    // An APFS volume (disk3s5) is a synthesized disk over the container's physical store (disk0s2 of disk0): its own counters are empty.
    diskCounters: async () => ({ disk3s5: { read: null, write: null, physical: 'disk3' }, disk3: { read: 9, write: 9, physical: 'disk3' },
      disk0s2: { read: 1000, write: 2000, physical: 'disk0' }, disk0: { read: 1000, write: 2000, physical: 'disk0' } }),
    networkCounters: async () => [{ id: 'en0', read: 5000, write: 6000 }, { id: 'en1', read: 70, write: 80 }],
    defaultInterface: async () => 'en0',
    gpu: async () => [{ name: 'GPU 1', usage: 12, memory: 3e6, temperature: null }],
    temperature: async () => null,
    load: () => [3.5, 2.25, 1], cores: () => 8, processes: async () => ({ total: 420, runnable: 3 }),
    diskInstance: async () => undefined,
    bootToken: async () => '1700000000',
    delay: async () => {}, now: () => 1_700_000_000_123,
    ...over,
  };
}
const byId = (result, id) => result.samples.find(s => s.seriesId === id);

test('sample answers the series of the contract: only its fields, and what the machine gives', async () => {
  const result = await createSampler(probes()).sample();
  assert.equal(resultProblem(result), null);
  const ids = result.samples.map(s => s.seriesId);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, ['cpu.usage', 'load.1m', 'load.5m', 'load.15m', 'cpu.cores', 'processes.total', 'processes.runnable', 'memory.usage', 'memory.used', 'memory.available', 'swap.used', 'disk.abc.usage', 'disk.abc.available',
    'disk.io.read', 'disk.io.write', 'network.rx', 'network.tx', 'gpu.gpu-1.usage', 'gpu.gpu-1.memory.used', 'gpu.gpu-1.temperature', 'cpu.temperature']);
  const get = id => byId(result, id);
  assert.deepEqual(get('cpu.usage'), { seriesId: 'cpu.usage', name: 'CPU 使用率', unit: '%', kind: 'gauge', observedAt: 1_700_000_000_123, value: 75, quality: 'ok', group: 'cpu', overview: true });
  assert.deepEqual(['load.1m', 'load.5m', 'load.15m', 'cpu.cores', 'processes.total', 'processes.runnable'].map(id => get(id).value), [3.5, 2.25, 1, 8, 420, 3]);
  assert.equal(get('memory.usage').value, 75);
  assert.equal(get('memory.usage').overview, true);
  assert.equal(get('memory.used').value, 24 * GB);
  assert.equal(get('memory.available').value, 8 * GB);
  assert.equal(get('swap.used').value, GB);
  assert.equal(get('disk.abc.usage').value, 60);
  assert.equal(get('disk.abc.available').value, 4e11);
  assert.equal('overview' in get('swap.used'), false);
});

test('CPU usage is 100 * (1 - idle) over the ticks since the last sample, clamped to 0..100, kept in memory only', async () => {
  const frames = [{ idle: 0, total: 0 }, { idle: 25, total: 100 }, { idle: 125, total: 200 }, { idle: 125, total: 300 }];
  let n = 0;
  const sampler = createSampler(probes({ cpu: () => frames[n++] }));
  assert.equal(byId(await sampler.sample(), 'cpu.usage').value, 75);   // first: over the short baseline window (frames 0, 1)
  assert.equal(byId(await sampler.sample(), 'cpu.usage').value, 0);    // frame 2: all idle
  assert.equal(byId(await sampler.sample(), 'cpu.usage').value, 100);  // frame 3: none idle
  const stuck = createSampler(probes({ cpu: () => ({ idle: 1, total: 1 }) }));
  assert.equal(byId(await stuck.sample(), 'cpu.usage').quality, 'unsupported');
});

test('disk I/O and network are raw cumulative counters with a reset token stable across samples, and a new one with the default interface', async () => {
  let iface = 'en0', boots = 0;
  const sampler = createSampler(probes({ defaultInterface: async () => iface, bootToken: async () => `boot${++boots}` }));
  const first = await sampler.sample(), second = await sampler.sample();
  for (const id of ['disk.io.read', 'disk.io.write', 'network.rx', 'network.tx']) assert.equal(byId(first, id).kind, 'counter', id), assert.equal(byId(first, id).unit, 'B', id);
  assert.deepEqual([byId(first, 'disk.io.read').value, byId(first, 'disk.io.write').value, byId(first, 'network.rx').value, byId(first, 'network.tx').value], [1000, 2000, 5000, 6000]);
  assert.equal(boots, 1, 'the boot is read once');
  for (const id of ['disk.io.read', 'disk.io.write', 'network.rx', 'network.tx']) assert.equal(byId(first, id).resetToken, byId(second, id).resetToken, id);
  assert.equal(byId(first, 'network.rx').resetToken, 'boot1:en0');
  assert.equal(byId(first, 'disk.io.read').resetToken, 'boot1:disk0');
  iface = 'en1';
  const third = await sampler.sample();
  assert.equal(byId(third, 'network.rx').resetToken, 'boot1:en1');
  assert.equal(byId(third, 'network.rx').value, 70);
  assert.equal(byId(third, 'disk.io.read').resetToken, 'boot1:disk0');
});

test('an APFS volume is read through its physical stores, not its synthesized disk; a disk counted by several volumes is counted once', async () => {
  const result = await createSampler(probes({
    volumes: async () => [{ id: 'a', device: 'disk3s5', name: 'A', total: 10, available: 5, stores: ['disk0s2'] }, { id: 'b', device: 'disk3s6', name: 'B', total: 10, available: 5, stores: ['disk0s2'] },
      { id: 'c', device: 'sda1', name: 'C', total: 10, available: 5 }],
    diskCounters: async () => ({ disk0s2: { read: 10, write: 20, physical: 'disk0' }, disk0: { read: 10, write: 20, physical: 'disk0' }, sda1: { read: 1, write: 2 } }),
  })).sample();
  assert.deepEqual([byId(result, 'disk.io.read').value, byId(result, 'disk.io.write').value], [11, 22]);
  assert.equal(byId(result, 'disk.io.read').resetToken, '1700000000:disk0,sda1');
});

test('the disks that are summed are in the reset token: a disk coming or going starts a new run; a long set is hashed', async () => {
  let volumes = [{ id: 'a', device: 'disk3s5', name: 'A', total: 10, available: 5, stores: ['disk0s2'] }];
  const counters = { disk0s2: { read: 10, write: 20, physical: 'disk0' }, disk0: { read: 10, write: 20, physical: 'disk0' }, disk5: { read: 5000, write: 6000 } };
  const sampler = createSampler(probes({ volumes: async () => volumes, diskCounters: async () => counters }));
  const before = await sampler.sample();
  volumes = [...volumes, { id: 'e', device: 'disk5', name: 'E', total: 10, available: 5 }];
  const after = await sampler.sample(), again = await sampler.sample();
  assert.equal(byId(before, 'disk.io.read').resetToken, '1700000000:disk0');
  assert.equal(byId(after, 'disk.io.read').resetToken, '1700000000:disk0,disk5');
  assert.equal(byId(after, 'disk.io.write').resetToken, byId(again, 'disk.io.write').resetToken);
  assert.equal(byId(after, 'disk.io.read').value, 5010);
  volumes = Array.from({ length: 30 }, (_, i) => ({ id: `v${i}`, device: `nvme${i}n1p1`, name: 'N', total: 10, available: 5 }));
  const many = Object.fromEntries(volumes.map(v => [v.device, { read: 1, write: 1 }]));
  const long = createSampler(probes({ volumes: async () => volumes, diskCounters: async () => many }));
  const token = byId(await long.sample(), 'disk.io.read').resetToken;
  assert.match(token, /^1700000000:[0-9a-f]{32}$/);
  assert.equal(resultProblem(await long.sample()), null);
});

test('no partial sum of disks: a disk that lacks a direction makes that direction an error, the other stays', async () => {
  const result = await createSampler(probes({
    volumes: async () => [{ id: 'a', device: 'disk3s5', name: 'A', total: 10, available: 5, stores: ['disk0s2'] }, { id: 'e', device: 'disk5', name: 'E', total: 10, available: 5 }],
    diskCounters: async () => ({ disk0s2: { read: 10, write: null, physical: 'disk0' }, disk0: { read: 10, write: null, physical: 'disk0' }, disk5: { read: 5, write: 6 } }),
  })).sample();
  assert.equal(resultProblem(result), null);
  assert.deepEqual([byId(result, 'disk.io.read').value, byId(result, 'disk.io.read').quality], [15, 'ok']);
  assert.deepEqual([byId(result, 'disk.io.write').value, byId(result, 'disk.io.write').quality, byId(result, 'disk.io.write').error], [null, 'error', '磁盘 disk0 的累计字节不可读']);
});

test('on Linux a mount with no counter of its own does not take away the disks that read; an LVM device counts as its kernel name', async () => {
  const volumes = [{ id: 'a', device: 'sda2', name: '根', total: 10, available: 5, stores: ['sda2'] },
    { id: 'b', device: 'vg0-home', name: 'home', total: 10, available: 5, stores: ['dm-0'] },
    { id: 'c', device: 'tank', name: '虚拟', total: 10, available: 5, stores: ['tank'] }];
  let counters = { sda2: { read: 100, write: 200 }, 'dm-0': { read: 1, write: 2 } };
  const sampler = createSampler(probes({ volumes: async () => volumes, diskCounters: async () => counters }));
  const result = await sampler.sample();
  assert.deepEqual([byId(result, 'disk.io.read').value, byId(result, 'disk.io.write').value], [101, 202]);
  assert.equal(byId(result, 'disk.io.read').resetToken, '1700000000:dm-0,sda2');
  assert.equal(byId(result, 'disk.io.write').resetToken, '1700000000:dm-0,sda2');
  counters = { sda2: { read: 100, write: 200 } };
  const gone = await sampler.sample();
  assert.deepEqual([byId(gone, 'disk.io.read').value, byId(gone, 'disk.io.read').resetToken], [100, '1700000000:sda2']);
  counters = {};
  const none = await sampler.sample();
  assert.deepEqual([byId(none, 'disk.io.read').value, byId(none, 'disk.io.read').quality, byId(none, 'disk.io.read').resetToken], [null, 'unsupported', '1700000000:']);
});

test('a device path is the kernel name of what it links to; one that does not resolve is its own name', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-name-'));
  writeFileSync(join(dir, 'dm-0'), '');
  symlinkSync('dm-0', join(dir, 'vg0-home'));
  assert.equal(await kernelName(join(dir, 'vg0-home')), 'dm-0');
  assert.equal(await kernelName(join(dir, 'sda2')), 'sda2');
});

test('a default interface that does not read is an error, never a counter at zero', async () => {
  const failing = await createSampler(probes({ networkCounters: async () => { throw new Error('netstat 退出 1'); } })).sample();
  assert.equal(resultProblem(failing), null);
  for (const id of ['network.rx', 'network.tx']) assert.deepEqual([byId(failing, id).value, byId(failing, id).quality, byId(failing, id).error], [null, 'error', 'netstat 退出 1'], id);
  const noDefault = await createSampler(probes({ defaultInterface: async () => { throw new Error('默认网卡不可读'); } })).sample();
  assert.deepEqual([byId(noDefault, 'network.rx').value, byId(noDefault, 'network.rx').quality, byId(noDefault, 'network.rx').error], [null, 'error', '默认网卡不可读']);
  const missing = await createSampler(probes({ defaultInterface: async () => 'en9' })).sample();
  assert.deepEqual([byId(missing, 'network.tx').value, byId(missing, 'network.tx').quality, byId(missing, 'network.tx').error], [null, 'error', '找不到默认网卡 en9']);
});

test('the interface counters are parsed from /proc/net/dev and netstat -ibn, and text with none is a failure', () => {
  assert.deepEqual(parseProcNetDev(`Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: 123456 100 0 0 0 0 0 0 7890 50 0 0 0 0 0 0
`), [{ id: 'lo', read: 1000, write: 1000 }, { id: 'eth0', read: 123456, write: 7890 }]);
  assert.deepEqual(parseNetstat(`Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
en0        1500  <Link#14>   aa:bb:cc:dd:ee:ff 51770412     0 270302442327 36200000     0 97792986535     0
en0        1500  192.168.1     192.168.1.2     51770412     - 270302442327 36200000     - 97792986535     -
utun0*     1380  <Link#16>                             0     0          0        0     0          0     0
`), [{ id: 'en0', read: 270302442327, write: 97792986535, instance: 'Link#14/aa:bb:cc:dd:ee:ff' }, { id: 'utun0', read: 0, write: 0, instance: 'Link#16' }]);
  assert.throws(() => parseNetstat('netstat: not found\n'));
  assert.throws(() => parseProcNetDev(''));
});

test('what the sensors do not give is unsupported with no value, not zero; what fails to read is an error with its message', async () => {
  const result = await createSampler(probes({ memory: async () => { throw new Error('读不到内存') }, gpu: async () => [{ name: 'GPU', usage: undefined, memory: NaN, temperature: null }] })).sample();
  assert.equal(resultProblem(result), null);
  for (const id of ['gpu.gpu.usage', 'gpu.gpu.memory.used', 'gpu.gpu.temperature', 'cpu.temperature']) {
    assert.deepEqual([byId(result, id).value, byId(result, id).quality, 'error' in byId(result, id)], [null, 'unsupported', false], id);
  }
  for (const id of ['memory.usage', 'memory.used', 'memory.available', 'swap.used']) assert.deepEqual([byId(result, id).value, byId(result, id).quality, byId(result, id).error], [null, 'error', '读不到内存'], id);
  assert.equal(byId(result, 'cpu.usage').quality, 'ok');
  const none = await createSampler(probes({ memory: async () => ({ total: GB, available: GB, swap: null, swapTotal: 0 }), gpu: async () => [], temperature: async () => 55 })).sample();
  assert.equal(byId(none, 'swap.used'), undefined);
  assert.equal(byId(none, 'cpu.temperature').value, 55);
});

test('a load, a count of cores or of processes that does not read is said so, never a zero', async () => {
  const result = await createSampler(probes({ load: () => null, cores: () => null, processes: async () => { throw new Error('ps 坏了'); } })).sample();
  assert.equal(resultProblem(result), null);
  for (const id of ['load.1m', 'load.5m', 'load.15m', 'cpu.cores']) assert.deepEqual([byId(result, id).value, byId(result, id).quality], [null, 'unsupported'], id);
  for (const id of ['processes.total', 'processes.runnable']) assert.deepEqual([byId(result, id).quality, byId(result, id).error], ['error', 'ps 坏了'], id);
});

test('series ids and names stay within their limits, and the batch within 500', async () => {
  const volumes = Array.from({ length: 300 }, (_, i) => ({ id: `v${i}`.padEnd(100, 'x'), device: `d${i}`, name: '长'.repeat(200), total: 10, available: 5 }));
  const result = await createSampler(probes({ volumes: async () => volumes })).sample();
  assert.equal(result.samples.length, 500);
  assert.equal(resultProblem(result), null);
});

test('every probe failing is a failed sample, not a sample of errors; one failing only is that series', async () => {
  const failing = () => { throw new Error('探测失败'); };
  const dead = probes({ cpu: failing, memory: failing, volumes: failing, diskCounters: failing, networkCounters: failing, defaultInterface: failing, gpu: failing, temperature: failing, load: failing, processes: failing });
  await assert.rejects(createSampler(dead).sample(), /没有有效读数：探测失败/);
  const one = await createSampler(probes({ gpu: failing })).sample();
  assert.equal(byId(one, 'cpu.usage').quality, 'ok');
  assert.equal(byId(one, 'gpu.gpu-1.usage'), undefined);
});

test('concurrent samples share one read', async () => {
  let reads = 0;
  const sampler = createSampler(probes({ memory: async () => { reads++; return { total: GB, available: GB / 2, swap: 0 }; } }));
  const [a, b] = await Promise.all([sampler.sample(), sampler.sample()]);
  assert.equal(a, b);
  assert.equal(reads, 1);
  await sampler.sample();
  assert.equal(reads, 2);
});

test('the sampling code writes no files, nor uses the record command; the module leaves its state to hotspots.mjs', () => {
  for (const file of ['../scripts/observe.mjs', '../main.mjs']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream|mkdir|rename\(|unlink|resource\.mjs'/, file);
  }
});

// A host as the module sees it: records of coda/machine@1, the writes of the source records, the handlers and watchers.
function host({ machines = [], hasMetrics = true, replaceFails = false } = {}) {
  const writes = [], handlers = {}, watchers = [], disposed = { handle: 0, watch: 0 }, puts = [];
  const coda = {
    plugin: { state: join(tmpdir(), 'machine-stats-unused') },
    async put(ref, value) { puts.push([ref, value]); return { id: 'r1' }; },
    handle(kind, operation, handler) {
      if (!hasMetrics) throw Object.assign(new Error('no such protocol'), { code: 'not_found' });
      handlers[`${kind}/${operation}`] = handler;
      return { dispose() { disposed.handle++; } };
    },
    async list(kind, filter) { assert.deepEqual([kind, filter], ['coda/machine@1', { scope: 'local' }]); return machines; },
    async watch(kind, fn, filter) { assert.deepEqual([kind, filter], ['coda/machine@1', { scope: 'local' }]); watchers.push(fn); return { dispose() { disposed.watch++; } }; },
    async replace(kind, items) { if (replaceFails) throw new Error('replace failed'); writes.push([kind, structuredClone(items)]); return []; },
  };
  return { coda, puts, writes, handlers, watchers, disposed, sample: () => handlers['metrics/source@1/sample']({}) };
}
const machine = (over = {}) => ({ id: ID, local: true, spec: { name: 'Mac Studio' }, ...over });
const settle = () => new Promise(resolve => setImmediate(resolve));
const fakeSampler = (result = { samples: [], observedAt: 1000 }) => ({ sample: async () => result });
const sourceOf = (name = 'Mac Studio', status = { state: 'idle', lastSampleAt: null }) => ({ key: KEY, spec: { objectId: `coda://machines/${KEY}`, name, sourceType: 'machine', intervalSeconds: 10 }, status });

test('without metrics installed, activation is silent: nothing handled, nothing published', async () => {
  const h = host({ hasMetrics: false, machines: [machine()] });
  await activate(h.coda, { sampler: fakeSampler() });
  await settle();
  assert.deepEqual(h.writes, []);
  assert.deepEqual(h.watchers, []);
  deactivate();
});

test('other errors of handling are not swallowed', async () => {
  const h = host();
  h.coda.handle = () => { throw Object.assign(new Error('bad'), { code: 'invalid_input' }); };
  await assert.rejects(activate(h.coda, { sampler: fakeSampler() }), { code: 'invalid_input' });
  deactivate();
});

test('the machine already there is published as a source of its lowercase ID, then the status follows each sample', async () => {
  const h = host({ machines: [{ id: OTHER, local: false, spec: { name: 'elsewhere' } }, machine()] });
  await activate(h.coda, { sampler: fakeSampler({ samples: [], observedAt: 4242 }) });
  await settle();
  assert.deepEqual(h.writes, [['metrics/source@1', [sourceOf()]]]);
  assert.deepEqual(await h.sample(), { samples: [] });
  await settle();
  assert.deepEqual(h.writes.at(-1), ['metrics/source@1', [sourceOf('Mac Studio', { state: 'ok', lastSampleAt: 4242 })]]);
  deactivate();
});

test('the machine arriving later, renamed, or deleted: published, republished, withdrawn; a copy of another machine is ignored', async () => {
  const h = host();
  await activate(h.coda, { sampler: fakeSampler() });
  await settle();
  assert.deepEqual(h.writes, []);
  const [notify] = h.watchers;
  notify({ type: 'ADDED', id: OTHER, entry: { id: OTHER, local: false, spec: { name: 'elsewhere' } } });
  notify({ type: 'ADDED', id: 'not-a-uuid', entry: { id: 'not-a-uuid', local: true, spec: {} } });
  await settle();
  assert.deepEqual(h.writes, []);
  notify({ type: 'ADDED', id: ID, entry: machine() });
  notify({ type: 'MODIFIED', id: ID, entry: machine() });
  await settle();
  assert.deepEqual(h.writes, [['metrics/source@1', [sourceOf()]]]);
  notify({ type: 'MODIFIED', id: ID, entry: machine({ spec: { name: '改名了' } }) });
  await settle();
  assert.equal(h.writes.at(-1)[1][0].spec.name, '改名了');
  assert.equal(h.writes.at(-1)[1][0].key, KEY);
  notify({ type: 'MODIFIED', id: ID, entry: machine({ spec: {} }) });
  await settle();
  assert.equal(h.writes.at(-1)[1][0].spec.name, hostname());
  notify({ type: 'DELETED', id: OTHER, entry: { id: OTHER, local: false, spec: {} } });
  await settle();
  assert.equal(h.writes.at(-1)[1].length, 1);
  notify({ type: 'DELETED', id: ID, entry: machine() });
  await settle();
  assert.deepEqual(h.writes.at(-1), ['metrics/source@1', []]);
  deactivate();
});

test('publishing is single-flight: requests during a write fold into one next write, that carries the latest status', async () => {
  const h = host({ machines: [machine()] });
  let release, calls = 0;
  const replace = h.coda.replace;
  h.coda.replace = async (kind, items) => { calls++; if (calls === 1) await new Promise(resolve => { release = resolve; }); return replace(kind, items); };
  let observedAt = 1;
  await activate(h.coda, { sampler: { sample: async () => ({ samples: [], observedAt: observedAt++ }) } });
  await h.sample(); await h.sample(); await h.sample();
  assert.equal(calls, 1);
  release();
  await settle();
  assert.equal(calls, 2);
  assert.deepEqual(h.writes.map(([, items]) => items[0].status), [{ state: 'idle', lastSampleAt: null }, { state: 'ok', lastSampleAt: 3 }]);
  deactivate();
});

test('a failing publish is logged and never fails sample', async () => {
  const h = host({ machines: [machine()], replaceFails: true });
  const logged = [], original = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await activate(h.coda, { sampler: fakeSampler({ samples: [{ seriesId: 'x' }], observedAt: 5 }) });
    assert.deepEqual(await h.sample(), { samples: [{ seriesId: 'x' }] });
    await settle();
  } finally { console.error = original; }
  assert.ok(logged.length >= 1 && logged.every(line => line.includes('replace failed')));
  deactivate();
});

test('a failing batch is the error status, with the last success kept and no empty error', async () => {
  const h = host({ machines: [machine()] });
  let fail = false;
  await activate(h.coda, { sampler: { sample: async () => { if (fail) throw new Error('x'.repeat(600)); return { samples: [], observedAt: 9 }; } } });
  await h.sample();
  fail = true;
  await assert.rejects(h.sample(), /xxx/);
  await settle();
  const { status } = h.writes.at(-1)[1][0];
  assert.deepEqual(Object.keys(status).sort(), ['error', 'lastSampleAt', 'state']);
  assert.equal(status.state, 'error');
  assert.equal(status.lastSampleAt, 9);
  assert.equal(status.error.length, 500);
  deactivate();
});

test('when every probe fails the source goes to the error status through the real sampler, and keeps the last success', async () => {
  const h = host({ machines: [machine()] });
  let broken = false;
  const failing = () => { throw new Error('探测失败'.repeat(200)); };
  const good = probes(), sampler = createSampler({ ...good, ...Object.fromEntries(['cpu', 'memory', 'volumes', 'diskCounters', 'networkCounters', 'defaultInterface', 'gpu', 'temperature', 'load', 'processes']
    .map(name => [name, (...args) => broken ? failing() : good[name](...args)])), now: () => (broken ? 2222 : 1111) });
  await activate(h.coda, { sampler });
  assert.equal((await h.sample()).samples.length > 0, true);
  broken = true;
  await assert.rejects(h.sample(), /没有有效读数/);
  await settle();
  const { status } = h.writes.at(-1)[1][0];
  assert.equal(status.state, 'error');
  assert.equal(status.lastSampleAt, 1111);
  assert.ok(status.error.length > 0 && status.error.length <= 500);
  deactivate();
});

test('a sample with no valid reading is a failed one even when some probes answer, and keeps the last success', async () => {
  const h = host({ machines: [machine()] });
  let broken = false;
  const good = probes(), failing = () => { throw new Error('探测失败'); };
  const sampler = createSampler({ ...good,
    cpu: (...args) => broken ? failing() : good.cpu(...args), memory: (...args) => broken ? failing() : good.memory(...args),
    networkCounters: (...args) => broken ? failing() : good.networkCounters(...args), volumes: async () => broken ? [] : good.volumes(), diskCounters: async () => broken ? {} : good.diskCounters(),
    load: () => broken ? null : good.load(), processes: async () => broken ? failing() : good.processes(),
    gpu: async () => broken ? [] : good.gpu(), now: () => broken ? 2222 : 1111 });
  await activate(h.coda, { sampler });
  await h.sample();
  broken = true;   // the default interface still answers, and nothing else gives a value
  await assert.rejects(h.sample(), /没有有效读数：探测失败/);
  await settle();
  const { status } = h.writes.at(-1)[1][0];
  assert.deepEqual([status.state, status.lastSampleAt], ['error', 1111]);
  deactivate();
});

test('the readings are judged as they are sent: a valid one cut off by the limit of 500 does not count', async () => {
  const h = host({ machines: [machine()] });
  let broken = false;
  const good = probes(), failing = () => { throw new Error('探测失败'); };
  const unreadable = Array.from({ length: 300 }, (_, i) => ({ id: `v${i}`, device: `d${i}`, name: 'V', total: null, available: null }));
  const sampler = createSampler({ ...good, cpu: (...args) => broken ? failing() : good.cpu(...args), memory: (...args) => broken ? failing() : good.memory(...args),
    load: () => broken ? null : good.load(), processes: async () => broken ? failing() : good.processes(),
    volumes: async () => broken ? unreadable : good.volumes(), temperature: async () => 55, now: () => broken ? 2222 : 1111 });
  await activate(h.coda, { sampler });
  assert.equal(byId(await h.sample(), 'cpu.temperature').value, 55);
  broken = true;   // cpu.temperature, the one valid reading, comes after the 600 of the volumes
  await assert.rejects(h.sample(), /没有有效读数/);
  await settle();
  const { status } = h.writes.at(-1)[1][0];
  assert.deepEqual([status.state, status.lastSampleAt], ['error', 1111]);
  deactivate();
});

test('deactivate disposes the handler and the watch, and nothing is published after it', async () => {
  const h = host({ machines: [machine()] });
  await activate(h.coda, { sampler: fakeSampler() });
  await settle();
  const count = h.writes.length;
  deactivate();
  assert.deepEqual(h.disposed, { handle: 2, watch: 1 });
  h.watchers[0]({ type: 'MODIFIED', id: ID, entry: machine({ spec: { name: '之后' } }) });
  await h.sample();
  await settle();
  assert.equal(h.writes.length, count);
  deactivate();
  assert.deepEqual(h.disposed, { handle: 2, watch: 1 });
});

test('a watch that is given after deactivate is disposed at once', async () => {
  const h = host({ machines: [machine()] });
  let give;
  h.coda.watch = () => new Promise(resolve => { give = resolve; });
  const activating = activate(h.coda, { sampler: fakeSampler() });
  await settle();
  deactivate();
  const watch = { disposed: 0, dispose() { this.disposed++; } };
  give(watch);
  await activating;
  assert.equal(watch.disposed, 1);
});

// --- Astra 评审的 5 项必须修缺陷 ---

// A clock to be moved by hand: what `activate` schedules waits in `pending` until `fire` runs it.
function fakeClock() {
  const pending = [], delays = [];
  return { pending, delays,
    setTimeout(fn, ms) { const timer = { fn, ms, unref() {} }; pending.push(timer); delays.push(ms); return timer; },
    clearTimeout(timer) { const index = pending.indexOf(timer); if (index >= 0) pending.splice(index, 1); },
    async fire() { const timer = pending.shift(); timer.fn(); await settle(); } };
}
const quiet = async fn => { const original = console.error; console.error = () => {}; try { await fn(); } finally { console.error = original; deactivate(); } };

test('a first publish that fails is sent again by the next event of the same machine, until the host takes it', () => quiet(async () => {
  const h = host({ machines: [machine()] }), clock = fakeClock(), replace = h.coda.replace;
  let failing = true, calls = 0;
  h.coda.replace = async (kind, items) => { calls++; if (failing) throw new Error('replace failed'); return replace(kind, items); };
  await activate(h.coda, { sampler: fakeSampler(), retryDelays: [5, 10], timers: clock });
  await settle();
  assert.deepEqual([calls, h.writes.length, clock.pending.length], [1, 0, 1]);
  failing = false;
  h.watchers[0]({ type: 'MODIFIED', id: ID, entry: machine() });   // the same ID and name as the one that never reached the host
  await settle();
  assert.deepEqual(h.writes, [['metrics/source@1', [sourceOf()]]]);
  assert.equal(clock.pending.length, 0, 'taken: the timer is cleared');
  h.watchers[0]({ type: 'MODIFIED', id: ID, entry: machine() });   // once taken, the same machine is not sent again
  await settle();
  assert.deepEqual([calls, h.writes.length], [2, 1]);
}));

test('with no event, the back-off timer sends it again with growing delays, until the host takes it', () => quiet(async () => {
  const h = host({ machines: [machine()] }), clock = fakeClock(), replace = h.coda.replace;
  let calls = 0;
  h.coda.replace = async (kind, items) => { if (++calls < 4) throw new Error('replace failed'); return replace(kind, items); };
  await activate(h.coda, { sampler: fakeSampler(), retryDelays: [5, 10], timers: clock });
  await settle();
  assert.deepEqual([calls, clock.pending.length], [1, 1]);
  await clock.fire();
  assert.deepEqual([calls, clock.pending.length], [2, 1]);
  await clock.fire();
  assert.deepEqual([calls, clock.pending.length], [3, 1]);
  await clock.fire();
  assert.deepEqual([calls, clock.pending.length, h.writes], [4, 0, [['metrics/source@1', [sourceOf()]]]]);
  assert.deepEqual(clock.delays, [5, 10, 10], 'the last delay is kept');
}));

test('deactivate clears the retry timer: nothing is left to run, nothing is sent after it', () => quiet(async () => {
  const h = host({ machines: [machine()] }), clock = fakeClock();
  let calls = 0;
  h.coda.replace = async () => { calls++; throw new Error('replace failed'); };
  await activate(h.coda, { sampler: fakeSampler(), retryDelays: [20], timers: clock });
  await settle();
  assert.deepEqual([calls, clock.pending.length], [1, 1]);
  deactivate();
  assert.equal(clock.pending.length, 0);
  assert.equal(calls, 1);
}));

test('a probe that never answers fails alone within probeTimeoutMs; the others read, and the next sample is not held by it nor stacks another call', async () => {
  let volumeCalls = 0;
  const sampler = createSampler(probes({ probeTimeoutMs: 30, volumes: () => { volumeCalls++; return new Promise(() => {}); } }));
  const started = Date.now();
  const first = await sampler.sample();
  assert.ok(Date.now() - started < 1000);
  assert.equal(byId(first, 'cpu.usage').quality, 'ok');
  assert.equal(byId(first, 'memory.usage').quality, 'ok');
  assert.equal(byId(first, 'network.rx').quality, 'ok');
  for (const id of ['disk.io.read', 'disk.io.write']) assert.deepEqual([byId(first, id).quality, byId(first, id).error], ['error', 'volumes 读取超时']);
  const again = Date.now();
  const second = await sampler.sample();
  assert.ok(Date.now() - again < 1000);
  assert.equal(byId(second, 'cpu.usage').quality, 'ok');
  assert.equal(volumeCalls, 1, 'the hung call is not called again while it has not come back');
});

test('an interface or a disk of the same name that was created again has another reset token, though its counter is larger', async () => {
  let nic = { id: 'eth0', read: 100, write: 100, instance: '2' }, disk = { read: 100, write: 100, instance: 'serial-a' };
  const sampler = createSampler(probes({ defaultInterface: async () => 'eth0', networkCounters: async () => [nic],
    volumes: async () => [{ id: 'v', device: 'sda1', name: 'V', total: 10, available: 5 }], diskCounters: async () => ({ sda1: disk }) }));
  const before = await sampler.sample();
  assert.equal(byId(before, 'network.rx').resetToken, '1700000000:eth0:2');
  nic = { id: 'eth0', read: 200, write: 200, instance: '7' };
  disk = { read: 200, write: 200, instance: 'serial-b' };
  const after = await sampler.sample();
  for (const id of ['network.rx', 'network.tx', 'disk.io.read', 'disk.io.write']) assert.notEqual(byId(before, id).resetToken, byId(after, id).resetToken, id);
  assert.equal(resultProblem(after), null);
  const same = await sampler.sample();
  for (const id of ['network.rx', 'disk.io.write']) assert.equal(byId(after, id).resetToken, byId(same, id).resetToken, id);
  // The Linux disks have their instance read apart from the counters.
  let serial = 'a';
  const linux = createSampler(probes({ volumes: async () => [{ id: 'v', device: 'sda1', name: 'V', total: 10, available: 5 }], diskCounters: async () => ({ sda1: { read: 1, write: 1 } }),
    diskInstance: async name => `${name}:${serial}` }));
  const one = byId(await linux.sample(), 'disk.io.read').resetToken;
  serial = 'b';
  assert.notEqual(one, byId(await linux.sample(), 'disk.io.read').resetToken);
  const long = createSampler(probes({ defaultInterface: async () => 'x'.repeat(200), networkCounters: async () => [{ id: 'x'.repeat(200), read: 1, write: 1, instance: '1' }] }));
  assert.match(byId(await long.sample(), 'network.rx').resetToken, /^1700000000:[0-9a-f]{32}$/);
});

test('a GPU keeps the series of its hardware when another one goes away; with no hardware ID only the same model twice is numbered', async () => {
  let gpus = [{ id: '00000000:01:00.0', name: 'RTX', usage: 1, memory: 2, temperature: 3 }, { id: 'GPU-ABCD/1234', name: 'RTX', usage: 4, memory: 5, temperature: 6 }];
  const sampler = createSampler(probes({ gpu: async () => gpus }));
  const ids = result => result.samples.filter(s => s.seriesId.startsWith('gpu.')).map(s => s.seriesId);
  const both = ids(await sampler.sample());
  gpus = [gpus[1]];
  const only = await sampler.sample();
  assert.deepEqual(ids(only), ['gpu.gpu-abcd-1234.usage', 'gpu.gpu-abcd-1234.memory.used', 'gpu.gpu-abcd-1234.temperature']);
  assert.deepEqual(both.slice(3), ids(only));
  assert.equal(byId(only, 'gpu.gpu-abcd-1234.usage').value, 4);
  assert.equal(resultProblem(only), null);
  gpus = [{ name: 'Radeon', usage: 1 }, { name: 'Radeon', usage: 2 }, { name: 'Other', usage: 3 }];
  assert.deepEqual(ids(await sampler.sample()).filter(id => id.endsWith('.usage')), ['gpu.radeon-1.usage', 'gpu.radeon-2.usage', 'gpu.other.usage']);
  gpus = [{ id: 'y'.repeat(300), name: 'Long', usage: 1 }];
  assert.equal(resultProblem(await sampler.sample()), null);
});

test('swap used is only given where there is swap space: none configured is no series, an unused one is a real zero', async () => {
  const none = await createSampler(probes({ memory: async () => ({ total: GB, available: GB, swap: 0, swapTotal: 0 }) })).sample();
  assert.equal(byId(none, 'swap.used'), undefined);
  const unused = await createSampler(probes({ memory: async () => ({ total: GB, available: GB, swap: 0, swapTotal: GB }) })).sample();
  assert.deepEqual([byId(unused, 'swap.used').value, byId(unused, 'swap.used').quality], [0, 'ok']);
});

test('the commands of the observation path are killed at their time, not waited for; df of the local file systems is read as the system prints it', { timeout: 5000 }, async () => {
  await assert.rejects(limited('/bin/sleep', ['5'], 50), { killed: true, signal: 'SIGKILL' });
  assert.deepEqual(parseDf(`Filesystem     1024-blocks      Used Available Capacity  Mounted on
/dev/disk3s1s1   971350180  11000000 400000000     3%    /
/dev/disk3s5     971350180 500000000 400000000    56%    /System/Volumes/Data
`, false), [{ fs: '/dev/disk3s1s1', type: undefined, size: 971350180 * 1024, available: 400000000 * 1024, mount: '/' },
    { fs: '/dev/disk3s5', type: undefined, size: 971350180 * 1024, available: 400000000 * 1024, mount: '/System/Volumes/Data' }]);
  assert.deepEqual(parseDf(`Filesystem     Type 1K-blocks    Used Available Use% Mounted on
/dev/nvme0n1p2 ext4  100000  40000  60000  40% /
/dev/sdb1      ext4  200  100  100  50% /media/My SSD
`, true), [{ fs: '/dev/nvme0n1p2', type: 'ext4', size: 100000 * 1024, available: 60000 * 1024, mount: '/' },
    { fs: '/dev/sdb1', type: 'ext4', size: 200 * 1024, available: 100 * 1024, mount: '/media/My SSD' }]);
});

test('a probe that hangs is waited on once: later samples fail it at once, and attach nothing more to the call', async () => {
  const hung = new Promise(() => {});
  let attached = 0, calls = 0;
  const then = hung.then.bind(hung);
  hung.then = (...args) => { attached++; return then(...args); };
  const sampler = createSampler(probes({ probeTimeoutMs: 20, volumes: () => { calls++; return hung; } }));
  const first = await sampler.sample();
  const afterFirst = attached;
  assert.ok(afterFirst > 0);
  for (let i = 0; i < 3; i++) {
    const next = await sampler.sample();
    assert.equal(byId(next, 'disk.io.read').error, 'volumes 读取超时');
    assert.equal(byId(next, 'cpu.usage').quality, 'ok');
  }
  assert.equal(attached, afterFirst);
  assert.equal(calls, 1);
  assert.equal(byId(first, 'disk.io.read').error, 'volumes 读取超时');
});

test('a hung probe that comes back is called afresh by the next sample', async () => {
  let release, calls = 0;
  const sampler = createSampler(probes({ probeTimeoutMs: 20, volumes: () => { calls++; return calls === 1 ? new Promise(resolve => { release = resolve; }) : probes().volumes(); } }));
  assert.equal(byId(await sampler.sample(), 'disk.io.read').quality, 'error');
  release([]);
  await settle();
  assert.equal(byId(await sampler.sample(), 'disk.io.read').quality, 'ok');
  assert.equal(calls, 2);
});

test('Linux block counters are those of the devices whose sysfs generation is the same before and after /proc/diskstats is read', async () => {
  const diskstats = () => Promise.resolve(`   8       0 sda 1 0 10 0 2 0 20 0 0 0 0
   8       1 sda1 1 0 100 0 2 0 200 0 0 0 0
 259       0 nvme0n1 1 0 5 0 2 0 6 0 0 0 0`);
  let reads = 0;   // three reads of generations before /proc/diskstats and three after: sda1 comes back as another node on the second round
  const counted = async round => linuxDiskCounters({ names: async () => ['sda', 'sda1', 'nvme0n1'], diskstats,
    generation: async name => { reads++; return round === 'same' || name !== 'sda1' || reads <= 3 ? `${name}-1` : 'new'; } });
  assert.deepEqual(await counted('same'), { sda: { read: 5120, write: 10240, generation: 'sda-1' }, sda1: { read: 51200, write: 102400, generation: 'sda1-1' },
    nvme0n1: { read: 2560, write: 3072, generation: 'nvme0n1-1' } });
  reads = 0;
  const changed = await counted('changed');
  assert.deepEqual(Object.keys(changed), ['sda', 'nvme0n1']);
  // Only a generation read both before and after counts: none to read, or a disk that appeared after the devices were listed, is left out.
  assert.deepEqual(await linuxDiskCounters({ names: async () => ['sda'], diskstats, generation: async () => { throw new Error('gone'); } }), {});
  assert.deepEqual(await linuxDiskCounters({ names: async () => ['sda'], diskstats, generation: async name => name === 'sda' ? 'sda-1' : '' }), { sda: { read: 5120, write: 10240, generation: 'sda-1' } });
  assert.deepEqual(Object.keys(await linuxDiskCounters({ names: async () => ['sda', 'nvme0n1'], diskstats, generation: async name => `${name}-1` })), ['sda', 'nvme0n1'],
    'sda1 is in /proc/diskstats but was not listed: no generation before');
});

test('the same disk plugged in again under its name and serial has another reset token: its sysfs generation is part of it', async () => {
  let generation = '70@1000.5';
  const sampler = createSampler(probes({ volumes: async () => [{ id: 'v', device: 'sdb1', name: 'V', total: 10, available: 5 }],
    diskCounters: async () => ({ sdb1: { read: 100, write: 100, generation } }), diskInstance: async () => '8:17/SERIAL' }));
  const before = await sampler.sample(), same = await sampler.sample();
  generation = '88@2000.5';
  const after = await sampler.sample();
  assert.equal(byId(before, 'disk.io.read').resetToken, byId(same, 'disk.io.read').resetToken);
  assert.equal(byId(before, 'disk.io.read').value, 100);
  assert.notEqual(byId(before, 'disk.io.read').resetToken, byId(after, 'disk.io.read').resetToken);
  assert.equal(resultProblem(after), null);
});

test('PCI addresses of lspci and nvidia-smi are one form', () => {
  assert.equal(pciAddress('01:00.0'), '0000:01:00.0');
  assert.equal(pciAddress('00000000:01:00.0'), '0000:01:00.0');
  assert.equal(pciAddress('0000:0A:00.1'), '0000:0a:00.1');
  assert.equal(pciAddress('1:0.0'), '0000:01:00.0');
  assert.equal(pciAddress('nonsense'), undefined);
  assert.equal(pciAddress(undefined), undefined);
});

test('a GPU keeps its three series when the nvidia-smi telemetry fails for a moment and comes back', async () => {
  const lspci = `0000:01:00.0 VGA compatible controller [0300]: NVIDIA Corporation GA102 [GeForce RTX 3090] [10de:2204] (rev a1)
0000:02:00.0 3D controller [0302]: NVIDIA Corporation GA102 [10de:2204] (rev a1)
0000:00:1f.3 Audio device [0403]: Intel Corporation Audio [8086:7a50]
`;
  const smi = 'GPU-aaaa, 00000000:01:00.0, NVIDIA GeForce RTX 3090, 1024, 37, 61\nGPU-bbbb, 00000000:02:00.0, NVIDIA RTX A, N/A, 5, 50\n';
  assert.deepEqual(linuxGpus(lspci, smi).map(g => [g.id, g.name, g.usage, g.memory, g.temperature]),
    [['0000:01:00.0', 'NVIDIA GeForce RTX 3090', 37, 1024 * 1024 ** 2, 61], ['0000:02:00.0', 'NVIDIA RTX A', 5, null, 50]]);
  assert.deepEqual(linuxGpus(lspci, '').map(g => [g.id, g.usage]), [['0000:01:00.0', null], ['0000:02:00.0', null]]);
  assert.deepEqual(linuxGpus('', smi).map(g => g.id), ['0000:01:00.0', '0000:02:00.0']);
  let frame = 0;
  const frames = [smi, '', smi];
  const sampler = createSampler(probes({ gpu: async () => linuxGpus(lspci, frames[frame++]).slice(0, 1) }));
  const ids = result => result.samples.filter(s => s.seriesId.startsWith('gpu.')).map(s => s.seriesId);
  const [up, down, back] = [ids(await sampler.sample()), ids(await sampler.sample()), ids(await sampler.sample())];
  assert.deepEqual(up, ['gpu.0000-01-00-0.usage', 'gpu.0000-01-00-0.memory.used', 'gpu.0000-01-00-0.temperature']);
  assert.deepEqual(down, up);
  assert.deepEqual(back, up);
});

test('a GPU command that times out fails alone and inside the time of the probe: the cards of lspci stay, with their series, before, during and after', async () => {
  const lspci = '0000:01:00.0 VGA compatible controller [0300]: NVIDIA Corporation GA102 [10de:2204] (rev a1)\n';
  const smi = 'GPU-aaaa, 00000000:01:00.0, NVIDIA GeForce RTX 3090, 1024, 37, 61\n';
  let frame = 0;
  const budgets = [];
  // The commands as a runner that is told what to do: the second frame's nvidia-smi is killed at its time, as `limited` does.
  const run = async (command, args, budget) => {
    budgets.push(budget);
    if (command === 'lspci') return { stdout: lspci };
    if (frame === 1) throw Object.assign(new Error('Command failed: nvidia-smi'), { killed: true, signal: 'SIGKILL' });
    return { stdout: smi };
  };
  const sampler = createSampler(probes({ probeTimeoutMs: 1000, gpu: async timeout => { try { return await linuxGpuProbe(timeout, undefined, run); } finally { frame++; } } }));
  const ids = result => result.samples.filter(s => s.seriesId.startsWith('gpu.')).map(s => s.seriesId);
  const up = await sampler.sample(), down = await sampler.sample(), back = await sampler.sample();
  assert.deepEqual(ids(up), ['gpu.0000-01-00-0.usage', 'gpu.0000-01-00-0.memory.used', 'gpu.0000-01-00-0.temperature']);
  assert.deepEqual(ids(down), ids(up));
  assert.deepEqual(ids(back), ids(up));
  assert.deepEqual([byId(up, 'gpu.0000-01-00-0.usage').value, byId(down, 'gpu.0000-01-00-0.usage').quality, byId(back, 'gpu.0000-01-00-0.usage').value], [37, 'unsupported', 37]);
  assert.ok(budgets.length === 6 && budgets.every(budget => budget > 0 && budget < 1000), 'the commands get less than the probe');
});

test('the record command reads /proc/diskstats alone: no sysfs generation, which a restricted container may not give', { skip: platform() !== 'linux' }, async () => {
  const counters = await diskCounters();
  assert.ok(Object.keys(counters).length > 0);
  for (const counter of Object.values(counters)) assert.equal('generation' in counter, false);
});
