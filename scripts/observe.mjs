// The `metrics/source@1` samples of this machine (main.mjs): the series `sample` answers with, read once per call, only on
// request. It shares collect.mjs's read-only probes with the record command and keeps nothing of that command's: the one
// state here is the last CPU ticks, in this process's memory. Counters (disk I/O, network bytes) are raw cumulative bytes,
// which `metrics` turns into rates; nothing here differences them.
import si from 'systeminformation';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { cpus, loadavg, platform } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import * as collect from './collect.mjs';
import { counts } from './processes.mjs';

const exec = promisify(execFile);
const MAX_SAMPLES = 500;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const text = (value, max) => String(value).slice(0, max);
const percent = (part, whole) => finite(part) && finite(whole) && whole > 0 ? Math.min(100, Math.max(0, 100 * part / whole)) : null;
// A reset token names a counter's run: more than the field holds is a deterministic short hash.
const token = (...parts) => { const joined = parts.join(':'); return joined.length <= 128 ? joined : `${parts[0]}:${createHash('sha256').update(joined).digest('hex').slice(0, 32)}`; };
const slug = value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const message = error => text(error?.message || error || 'unreadable', 500);

// What identifies this boot of the machine, read once: it stays the same across samples, and changes when the counters restart.
async function readBootToken() {
  try {
    if (platform() === 'darwin') {
      const { stdout } = await exec('/usr/sbin/sysctl', ['-n', 'kern.boottime'], { timeout: 2500 });
      const sec = /sec\s*=\s*(\d+)/.exec(stdout)?.[1];
      if (sec) return sec;
    } else if (platform() === 'linux') {
      const id = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      if (id) return id;
    }
  } catch {}
  return randomUUID();
}

// The cumulative bytes of each interface, from what the system itself prints: a failed command or text with no interface is a
// failure to read, never a counter at zero.
const interfaces = rows => { if (!rows.length) throw new Error('读不到任何网卡的累计字节'); return rows; };
export function parseProcNetDev(content) {
  return interfaces(content.split('\n').flatMap(line => {
    const [name, rest] = line.split(':');
    const fields = rest?.trim().split(/\s+/).map(Number);
    return fields?.length >= 9 && [fields[0], fields[8]].every(Number.isFinite) ? [{ id: name.trim(), read: fields[0], write: fields[8] }] : [];
  }));
}
// `netstat -ibn`: the `<Link#n>` row of each interface ends in Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll, with or without an address before them.
// The link number (and the hardware address, when there is one) is the interface's instance: a re-created interface of the same name has another.
export function parseNetstat(content) {
  return interfaces(content.split('\n').flatMap(line => {
    const fields = line.trim().split(/\s+/), counters = fields.slice(-7).map(Number);
    return fields.length >= 10 && fields[2].startsWith('<Link#') && [counters[2], counters[5]].every(Number.isFinite)
      ? [{ id: fields[0].replace(/\*$/, ''), read: counters[2], write: counters[5], instance: [fields[2].slice(1, -1), fields.length >= 11 ? fields[3] : ''].filter(Boolean).join('/') }] : [];
  }));
}
async function readNetworkCounters() {
  if (platform() === 'linux') {
    const rows = parseProcNetDev(await readFile('/proc/net/dev', 'utf8'));
    return Promise.all(rows.map(async row => ({ ...row, instance: await readFile(`/sys/class/net/${row.id}/ifindex`, 'utf8').then(text => text.trim() || undefined, () => undefined) })));
  }
  if (platform() === 'darwin') return parseNetstat((await exec('/usr/sbin/netstat', ['-ibn'], { timeout: 2500, maxBuffer: 8 * 1024 * 1024 })).stdout);
  throw new Error('这个系统读不到网卡的累计字节');
}
async function readDefaultInterface() {
  const name = await si.networkInterfaceDefault();
  if (!name) throw new Error('默认网卡不可读');
  return name;
}

// Windows has no load average: Node.js answers zeros there, which are not a reading.
const readLoad = () => platform() === 'win32' ? null : loadavg();

const probes = {
  load: readLoad, cores: () => cpus().length || null, processes: counts,
  cpu: collect.cpu, memory: collect.memory, volumes: collect.volumes, diskCounters: () => collect.diskCounters({ generations: true }), networkCounters: readNetworkCounters,
  gpu: collect.gpu, temperature: async () => (await si.cpuTemperature()).main,
  defaultInterface: readDefaultInterface, bootToken: readBootToken, diskInstance: collect.blockInstance,
};

// A sampler of its own state: `sample()` answers `{ samples }`; calls made while one runs share it.
export function createSampler(overrides = {}) {
  const deps = { ...probes, now: Date.now, delay: sleep, baseline: 200, probeTimeoutMs: 5000, ...overrides };
  let previous = null, running = null, bootToken = null;
  const pending = new Map();

  // A probe is given `probeTimeoutMs`: the one that has not answered by then is a failed reading of its own, and the others are not
  // held by it. It is not called again while its earlier call has not come back, and once it has timed out the later samples fail it
  // at once, without attaching anything more to that call: what is waiting on a hung probe does not grow with the samples.
  function within(name, fn) {
    let call = pending.get(name);
    if (call?.timedOut) return Promise.reject(new Error(`${name} 读取超时`));
    if (!call) {
      let promise;
      try { promise = Promise.resolve(fn()); } catch (error) { promise = Promise.reject(error); }
      const clear = () => pending.delete(name);
      call = { promise, timedOut: false };
      pending.set(name, call);
      promise.then(clear, clear);
    }
    const { promise } = call;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { call.timedOut = true; reject(new Error(`${name} 读取超时`)); }, deps.probeTimeoutMs);
      promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
    });
  }

  // The usage of the CPU since the ticks last read; the first time (or when no time has passed) over a short window.
  async function cpuUsage() {
    let now = deps.cpu();
    if (!previous || now.total <= previous.total) { previous = now; await deps.delay(deps.baseline); now = deps.cpu(); }
    const total = now.total - previous.total, idle = now.idle - previous.idle;
    previous = now;
    return total > 0 ? Math.min(100, Math.max(0, 100 * (1 - idle / total))) : null;
  }

  async function observe() {
    bootToken ??= deps.bootToken();
    const boot = await bootToken, observedAt = deps.now();
    const samples = [];
    // One reading of a group: `null` as `value` is unsupported (the sensor gives none), a failure is an error.
    const add = (seriesId, name, unit, kind, group, value, extra = {}) => {
      const sample = { seriesId: text(seriesId, 128), name: text(name, 128), unit, kind, observedAt, value: finite(value) ? value : null,
        quality: finite(value) ? 'ok' : extra.error === undefined ? 'unsupported' : 'error' };
      if (group) sample.group = group;
      if (extra.error !== undefined) sample.error = extra.error;
      if (extra.overview) sample.overview = true;
      if (extra.resetToken) sample.resetToken = text(extra.resetToken, 128);
      samples.push(sample);
    };
    const settle = async (name, fn) => { try { return { value: await within(name, fn) }; } catch (error) { return { error: message(error) }; } };
    const [cpu, memory, volumes, disks, network, defaultInterface, gpus, temperature, load, cores, processes] = await Promise.all([
      settle('cpu', cpuUsage), settle('memory', deps.memory), settle('volumes', () => deps.volumes(deps.probeTimeoutMs)), settle('diskCounters', deps.diskCounters), settle('networkCounters', deps.networkCounters),
      settle('defaultInterface', deps.defaultInterface), settle('gpu', () => deps.gpu(deps.probeTimeoutMs)), settle('temperature', deps.temperature),
      settle('load', deps.load), settle('cores', deps.cores), settle('processes', deps.processes)]);

    add('cpu.usage', 'CPU 使用率', '%', 'gauge', 'cpu', cpu.value, { error: cpu.error, overview: true });
    // What the usage does not tell once it is at 100%: how much is waiting. The load is to be read against the cores.
    [1, 5, 15].forEach((minutes, i) => add(`load.${minutes}m`, `${minutes} 分钟负载`, '', 'gauge', 'cpu', load.value?.[i], { error: load.error }));
    add('cpu.cores', '逻辑核数', '', 'gauge', 'cpu', cores.value, { error: cores.error });
    add('processes.total', '进程数', '', 'gauge', 'processes', processes.value?.total, { error: processes.error });
    add('processes.runnable', '可运行进程数', '', 'gauge', 'processes', processes.value?.runnable, { error: processes.error });
    const mem = memory.value, used = mem && finite(mem.total) && finite(mem.available) ? mem.total - mem.available : null;
    add('memory.usage', '内存使用率', '%', 'gauge', 'memory', percent(used, mem?.total), { error: memory.error, overview: true });
    add('memory.used', '内存已用', 'B', 'gauge', 'memory', used, { error: memory.error });
    add('memory.available', '内存可用', 'B', 'gauge', 'memory', mem?.available, { error: memory.error });
    // A machine with no swap space has no reading of it: not a swap used at zero.
    if (mem?.swapTotal > 0 || memory.error) add('swap.used', '交换空间已用', 'B', 'gauge', 'memory', mem?.swap, { error: memory.error });

    for (const v of volumes.value ?? []) {
      add(`disk.${v.id}.usage`, `${v.name} 使用率`, '%', 'gauge', 'disk', percent(v.total - v.available, v.total));
      add(`disk.${v.id}.available`, `${v.name} 可用`, 'B', 'gauge', 'disk', v.available);
    }
    // The physical disks under the volumes (an APFS volume's are its container's physical stores, a Linux one's its kernel name), each
    // counted once; a mount with no counter of its own, like a virtual one, is not among them. The sum is only given when every one reads, and the reset token names them, so that a disk coming or going starts a new run.
    const devices = new Map();
    const diskError = disks.error ?? volumes.error;
    for (const v of diskError ? [] : volumes.value) {
      for (const store of v.stores?.length ? v.stores : [v.device]) {
        const drive = disks.value[store]?.physical ?? store;
        if (disks.value[drive]) devices.set(drive, disks.value[drive]);
      }
    }
    const instances = await Promise.all([...devices].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(async ([drive, counter]) => {
      // The device's own identity, and the generation of its sysfs node that the counters were read with.
      const instance = [counter?.instance ?? await settle(`diskInstance:${drive}`, () => deps.diskInstance(drive)).then(({ value }) => value), counter?.generation].filter(Boolean).join('/');
      return instance ? `${drive}=${instance}` : drive;
    }));
    const names = instances.join(','), signature = names.length > 64 ? createHash('sha256').update(names).digest('hex').slice(0, 32) : names;
    const total = key => {
      let sum = 0;
      for (const [drive, counter] of devices) if (finite(counter?.[key])) sum += counter[key]; else return { error: `磁盘 ${drive} 的累计字节不可读` };
      return devices.size ? { value: sum } : {};
    };
    for (const [id, name, key] of [['disk.io.read', '磁盘读取', 'read'], ['disk.io.write', '磁盘写入', 'write']]) {
      const { value, error } = total(key);
      add(id, name, 'B', 'counter', 'disk', value, { error: diskError ?? error, resetToken: `${boot}:${signature}` });
    }

    const iface = defaultInterface.value, nic = network.value?.find(n => n.id === iface);
    const netError = network.error ?? defaultInterface.error ?? (nic ? undefined : `找不到默认网卡 ${iface}`);
    const netToken = token(boot, iface ?? '', ...nic?.instance ? [nic.instance] : []);
    add('network.rx', '网络下载', 'B', 'counter', 'network', nic?.read, { error: netError, resetToken: netToken });
    add('network.tx', '网络上传', 'B', 'counter', 'network', nic?.write, { error: netError, resetToken: netToken });

    // A GPU's series is named by its hardware identity, never by its place in the list: one going away leaves the others' as they were.
    // Only the cards with nothing but a model to tell them apart (the same one more than once) are numbered, in their order.
    const keys = (gpus.value ?? []).map(g => { const key = slug(g.id ?? g.model ?? g.name); return key.length > 64 ? createHash('sha256').update(key).digest('hex').slice(0, 24) : key || 'gpu'; });
    const seen = new Map();
    (gpus.value ?? []).forEach((g, i) => {
      const n = (seen.get(keys[i]) ?? 0) + 1;
      seen.set(keys[i], n);
      const key = keys.filter(other => other === keys[i]).length > 1 ? `${keys[i]}-${n}` : keys[i];
      add(`gpu.${key}.usage`, `${g.name} 使用率`, '%', 'gauge', 'gpu', g.usage);
      add(`gpu.${key}.memory.used`, `${g.name} 显存已用`, 'B', 'gauge', 'gpu', g.memory);
      add(`gpu.${key}.temperature`, `${g.name} 温度`, '°C', 'gauge', 'temperature', g.temperature);
    });
    add('cpu.temperature', 'CPU 温度', '°C', 'gauge', 'temperature', temperature.value, { error: temperature.error });
    const sent = samples.slice(0, MAX_SAMPLES);
    // The number of cores is a fact of the machine, not a reading: it alone does not make a sample.
    if (!sent.some(s => s.quality === 'ok' && s.seriesId !== 'cpu.cores')) throw new Error(`没有有效读数：${sent.find(s => s.error)?.error ?? '各项都不支持'}`);
    return { samples: sent, observedAt };
  }

  return { sample: () => running ??= observe().finally(() => { running = null; }) };
}
