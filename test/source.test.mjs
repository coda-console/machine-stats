import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { kernelName } from '../scripts/collect.mjs';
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
    memory: async () => ({ total: 32 * GB, available: 8 * GB, swap: GB }),
    volumes: async () => [{ id: 'abc', device: 'disk3s5', name: 'Data', total: 1e12, available: 4e11, stores: ['disk0s2'] }],
    // An APFS volume (disk3s5) is a synthesized disk over the container's physical store (disk0s2 of disk0): its own counters are empty.
    diskCounters: async () => ({ disk3s5: { read: null, write: null, physical: 'disk3' }, disk3: { read: 9, write: 9, physical: 'disk3' },
      disk0s2: { read: 1000, write: 2000, physical: 'disk0' }, disk0: { read: 1000, write: 2000, physical: 'disk0' } }),
    networkCounters: async () => [{ id: 'en0', read: 5000, write: 6000 }, { id: 'en1', read: 70, write: 80 }],
    defaultInterface: async () => 'en0',
    gpu: async () => [{ name: 'GPU 1', usage: 12, memory: 3e6, temperature: null }],
    temperature: async () => null,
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
  assert.deepEqual(ids, ['cpu.usage', 'memory.usage', 'memory.used', 'memory.available', 'swap.used', 'disk.abc.usage', 'disk.abc.available',
    'disk.io.read', 'disk.io.write', 'network.rx', 'network.tx', 'gpu.0.usage', 'gpu.0.memory.used', 'gpu.0.temperature', 'cpu.temperature']);
  const get = id => byId(result, id);
  assert.deepEqual(get('cpu.usage'), { seriesId: 'cpu.usage', name: 'CPU 使用率', unit: '%', kind: 'gauge', observedAt: 1_700_000_000_123, value: 75, quality: 'ok', group: 'cpu', overview: true });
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
`), [{ id: 'en0', read: 270302442327, write: 97792986535 }, { id: 'utun0', read: 0, write: 0 }]);
  assert.throws(() => parseNetstat('netstat: not found\n'));
  assert.throws(() => parseProcNetDev(''));
});

test('what the sensors do not give is unsupported with no value, not zero; what fails to read is an error with its message', async () => {
  const result = await createSampler(probes({ memory: async () => { throw new Error('读不到内存') }, gpu: async () => [{ name: 'GPU', usage: undefined, memory: NaN, temperature: null }] })).sample();
  assert.equal(resultProblem(result), null);
  for (const id of ['gpu.0.usage', 'gpu.0.memory.used', 'gpu.0.temperature', 'cpu.temperature']) {
    assert.deepEqual([byId(result, id).value, byId(result, id).quality, 'error' in byId(result, id)], [null, 'unsupported', false], id);
  }
  for (const id of ['memory.usage', 'memory.used', 'memory.available', 'swap.used']) assert.deepEqual([byId(result, id).value, byId(result, id).quality, byId(result, id).error], [null, 'error', '读不到内存'], id);
  assert.equal(byId(result, 'cpu.usage').quality, 'ok');
  const none = await createSampler(probes({ memory: async () => ({ total: GB, available: GB, swap: null }), gpu: async () => [], temperature: async () => 55 })).sample();
  assert.equal(byId(none, 'swap.used'), undefined);
  assert.equal(byId(none, 'cpu.temperature').value, 55);
});

test('series ids and names stay within their limits, and the batch within 500', async () => {
  const volumes = Array.from({ length: 300 }, (_, i) => ({ id: `v${i}`.padEnd(100, 'x'), device: `d${i}`, name: '长'.repeat(200), total: 10, available: 5 }));
  const result = await createSampler(probes({ volumes: async () => volumes })).sample();
  assert.equal(result.samples.length, 500);
  assert.equal(resultProblem(result), null);
});

test('every probe failing is a failed sample, not a sample of errors; one failing only is that series', async () => {
  const failing = () => { throw new Error('探测失败'); };
  const dead = probes({ cpu: failing, memory: failing, volumes: failing, diskCounters: failing, networkCounters: failing, defaultInterface: failing, gpu: failing, temperature: failing });
  await assert.rejects(createSampler(dead).sample(), /没有有效读数：探测失败/);
  const one = await createSampler(probes({ gpu: failing })).sample();
  assert.equal(byId(one, 'cpu.usage').quality, 'ok');
  assert.equal(byId(one, 'gpu.0.usage'), undefined);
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

test('the sampling code reads and writes no files of its own, nor the record command', () => {
  for (const file of ['../scripts/observe.mjs', '../main.mjs']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream|mkdir|rename\(|unlink|resource\.mjs'|coda\.plugin\.state/, file);
  }
});

// A host as the module sees it: records of coda/machine@1, the writes of the source records, the handlers and watchers.
function host({ machines = [], hasMetrics = true, replaceFails = false } = {}) {
  const writes = [], handlers = {}, watchers = [], disposed = { handle: 0, watch: 0 };
  const coda = {
    handle(kind, operation, handler) {
      if (!hasMetrics) throw Object.assign(new Error('no such protocol'), { code: 'not_found' });
      handlers[`${kind}/${operation}`] = handler;
      return { dispose() { disposed.handle++; } };
    },
    async list(kind, filter) { assert.deepEqual([kind, filter], ['coda/machine@1', { scope: 'local' }]); return machines; },
    async watch(kind, fn, filter) { assert.deepEqual([kind, filter], ['coda/machine@1', { scope: 'local' }]); watchers.push(fn); return { dispose() { disposed.watch++; } }; },
    async replace(kind, items) { if (replaceFails) throw new Error('replace failed'); writes.push([kind, structuredClone(items)]); return []; },
  };
  return { coda, writes, handlers, watchers, disposed, sample: () => handlers['metrics/source@1/sample']({}) };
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
  const good = probes(), sampler = createSampler({ ...good, ...Object.fromEntries(['cpu', 'memory', 'volumes', 'diskCounters', 'networkCounters', 'defaultInterface', 'gpu', 'temperature']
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
  assert.deepEqual(h.disposed, { handle: 1, watch: 1 });
  h.watchers[0]({ type: 'MODIFIED', id: ID, entry: machine({ spec: { name: '之后' } }) });
  await h.sample();
  await settle();
  assert.equal(h.writes.length, count);
  deactivate();
  assert.deepEqual(h.disposed, { handle: 1, watch: 1 });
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
