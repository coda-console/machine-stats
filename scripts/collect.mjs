import si from 'systeminformation';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { cpus, totalmem, freemem, networkInterfaces, platform } from 'node:os';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { rate } from './metrics.mjs';
const exec = promisify(execFile), mac = platform() === 'darwin', linux = platform() === 'linux';
const run = async (command, args) => (await exec(command, args, { timeout: 2500, maxBuffer: 8 * 1024 * 1024 })).stdout;
// A command of the observation path: it is killed (not asked to stop) when it has not finished in `timeout` ms, and never blocks the event loop.
export const limited = (command, args, timeout) => exec(command, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
const attempt = async (fn, fallback = null) => { try { return await fn(); } catch { return fallback; } };
const read = path => readFile(path, 'utf8');
const numeric = value => value === undefined || value === null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
const id = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
// plutil accepts plist input over stdin; execFile's async form needs the pipe written explicitly.
async function plist(command, args) {
  const xml = await run(command, args);
  const json = await new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { timeout: 2500, maxBuffer: 8 * 1024 * 1024 }, (err, out) => err ? reject(err) : resolve(out));
    child.stdin.on('error', () => {}); child.stdin.end(xml);
  });
  return JSON.parse(json);
}
export function cpu() {
  return cpus().reduce((n, c) => ({ idle: n.idle + c.times.idle, total: n.total + Object.values(c.times).reduce((a, b) => a + b, 0) }), { idle: 0, total: 0 });
}
export function memoryFromMac(text, total, swapText) {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1]);
  const pages = name => Number(new RegExp(`${name}:\\s+(\\d+)`).exec(text)?.[1]);
  const used = (pages('Anonymous pages') - pages('Pages purgeable') + pages('Pages wired down') + pages('Pages occupied by compressor')) * page;
  const swapSize = key => { const m = new RegExp(`${key}\\s*=\\s*([\\d.]+)([MG])`).exec(swapText); return m ? Number(m[1]) * 1024 ** (m[2] === 'G' ? 3 : 2) : null; };
  return { total, available: Number.isFinite(used) ? Math.min(total, Math.max(0, total - used)) : null, swap: swapSize('used'), swapTotal: swapSize('total') };
}
export async function memory() {
  if (mac) {
    const [vm, swap] = await Promise.all([run('/usr/bin/vm_stat', []), attempt(() => run('/usr/sbin/sysctl', ['-n', 'vm.swapusage']), '')]);
    return memoryFromMac(vm, totalmem(), swap);
  }
  if (linux) {
    const info = await read('/proc/meminfo');
    const kb = key => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(info)?.[1]) * 1024;
    return { total: kb('MemTotal'), available: kb('MemAvailable'), swap: kb('SwapTotal') - kb('SwapFree'), swapTotal: kb('SwapTotal') };
  }
  return { total: totalmem(), available: freemem(), swap: null, swapTotal: (await attempt(() => si.mem()))?.swaptotal ?? null };
}
export function storageTree(nodes) {
  const media = {};
  function walk(nodes, stats, physical) {
    for (const n of nodes) {
      const next = n.Statistics ?? stats, drive = n.Whole && n['BSD Name'] ? n['BSD Name'] : physical;
      // The media's UUID and registry entry ID tell a disk from another that took its name later in the same boot.
      const instance = [n.UUID, n.IORegistryEntryID].filter(part => part !== undefined).join('/');
      if (n['BSD Name']) media[n['BSD Name']] = { read: numeric(next?.['Bytes (Read)']), write: numeric(next?.['Bytes (Write)']),
        name: n.IORegistryEntryName, physical: drive, ...(instance && { instance }) };
      walk(n.IORegistryEntryChildren ?? [], next, drive);
    }
  }
  walk(nodes); return media;
}
// `generations` (the observation path only) has the Linux counters checked against their sysfs nodes, below.
export async function diskCounters({ generations = false } = {}) {
  if (mac) return storageTree(await plist('/usr/sbin/ioreg', ['-r', '-c', 'IOBlockStorageDriver', '-a', '-l']));
  if (linux && generations) return linuxDiskCounters();
  if (linux) return Object.fromEntries((await read('/proc/diskstats')).trim().split('\n').map(line => {
    const x = line.trim().split(/\s+/); return [x[2], { read: Number(x[5]) * 512, write: Number(x[9]) * 512 }];
  }));
  return {};
}
// The generation of a block device is its sysfs node's inode and change time: a disk that is plugged in again under the same name (and
// WWID / serial) is registered anew, and so has another one. The counters are those of a device whose generation is the same before and
// after /proc/diskstats is read; one that changed meanwhile, appeared after the devices were listed, or has no generation to read is left
// out, so that the counters of the old disk are not taken for the new one's.
export async function linuxDiskCounters({ names = () => readdir('/sys/class/block'), generation = async name => { const node = await stat(`/sys/class/block/${name}`); return `${node.ino}@${node.ctimeMs}`; },
  diskstats = () => read('/proc/diskstats') } = {}) {
  const generations = async list => Object.fromEntries(await Promise.all(list.map(async name => [name, await attempt(() => generation(name), '')])));
  const before = await generations(await names()), rows = (await diskstats()).trim().split('\n').map(line => line.trim().split(/\s+/));
  const after = await generations(rows.map(x => x[2]));
  return Object.fromEntries(rows.flatMap(x => before[x[2]] && before[x[2]] === after[x[2]]
    ? [[x[2], { read: Number(x[5]) * 512, write: Number(x[9]) * 512, generation: before[x[2]] }]] : []));
}
// What tells a Linux block device from another that took its name later in the same boot: its device numbers, with the
// WWID / serial of the disk (a partition's is its parent's) or the UUID of a device-mapper device. Undefined when unreadable.
export async function blockInstance(name) {
  if (!linux) return undefined;
  return attempt(async () => {
    const dir = await realpath(`/sys/class/block/${name}`);
    const identity = async base => { for (const file of ['dm/uuid', 'wwid', 'device/wwid', 'device/serial']) { const value = (await attempt(() => read(join(base, file)), '')).trim(); if (value) return value; } return ''; };
    const partition = await attempt(async () => { await read(join(dir, 'partition')); return true; }, false);
    const parts = [(await attempt(() => read(join(dir, 'dev')), '')).trim(), await identity(dir) || (partition ? await identity(join(dir, '..')) : '')].filter(Boolean);
    return parts.length ? parts.join('/') : undefined;
  });
}
export function visibleVolumes(volumes, os = platform(), roles = {}) {
  const seen = new Set();
  return volumes.filter(v => {
    if (!v.fs.startsWith('/dev/') || seen.has(v.fs)) return false;
    if (os === 'darwin' && !(v.mount === '/System/Volumes/Data' || (v.mount.startsWith('/Volumes/') && !(roles[basename(v.fs)] ?? []).length))) return false;
    if (os !== 'darwin' && (/^\/(boot|snap)(\/|$)/.test(v.mount) || v.type === 'squashfs')) return false;
    seen.add(v.fs); return true;
  });
}
// The kernel's name of a mounted device (`/dev/mapper/vg0-home` is `dm-0` in /proc/diskstats); the path's own when it does not resolve.
export const kernelName = fs => attempt(async () => basename(await realpath(fs)), basename(fs));
// `df` of the observation path: the local file systems only (a network mount that does not answer would hold it), in the time given.
export function parseDf(text, typed) {
  const pattern = typed ? /^(.+?)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(?:\d+%|-)\s+(.+)$/ : /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(?:\d+%|-)\s+(.+)$/;
  return text.split('\n').flatMap(line => {
    const m = pattern.exec(line.trim());
    if (!m) return [];
    const [fs, type] = typed ? [m[1], m[2]] : [m[1]], [size, , available] = m.slice(typed ? 3 : 2, typed ? 6 : 5).map(n => Number(n) * 1024);
    return [{ fs, type, size, available, mount: m[typed ? 6 : 5] }];
  });
}
async function fsSize(timeout) {
  const typed = !mac;
  const result = await limited('df', typed ? ['-kPTlx', 'squashfs'] : ['-kPl'], timeout).catch(error => { if (error.killed || !error.stdout) throw error; return error; });
  return parseDf(result.stdout, typed);
}
export async function volumes(timeout) {
  const [fs, apfs] = await Promise.all([timeout ? fsSize(timeout) : si.fsSize(), mac ? attempt(() => plist('/usr/sbin/diskutil', ['apfs', 'list', '-plist']), {}) : {}]);
  const apfsVolumes = (apfs.Containers ?? []).flatMap(c => (c.Volumes ?? []).map(v => ({ ...v, stores: (c.PhysicalStores ?? []).map(s => s.DeviceIdentifier) })));
  const roles = Object.fromEntries(apfsVolumes.map(v => [v.DeviceIdentifier, v.Roles]));
  return Promise.all(visibleVolumes(fs, platform(), roles).map(async v => {
    const volume = apfsVolumes.find(a => a.DeviceIdentifier === basename(v.fs));
    return { id: id(volume?.APFSVolumeUUID ?? v.mount), device: basename(v.fs), name: volume?.Name ?? (v.mount === '/' ? '系统磁盘' : basename(v.mount)), total: v.size, available: v.available, stores: volume?.stores ?? (linux ? [await kernelName(v.fs)] : undefined) };
  }));
}
export async function network() {
  const physical = networkInterfaces();
  const rows = await si.networkStats('*');
  return rows.filter(n => n.iface !== 'lo' && n.iface !== 'lo0' && physical[n.iface]?.some(a => !a.internal)).map(n => ({
    id: n.iface, name: n.iface, read: n.rx_bytes, write: n.tx_bytes,
    default: !/^(utun|tun|tap|bridge|docker|veth|awdl|llw|anri)/.test(n.iface),
  }));
}
// The counters that need a two-second window, of what is asked for (`cpu`, `network`, `disks`).
async function sample(wanted) {
  const [net, disks] = await Promise.all([wanted.network ? attempt(network) : null, wanted.disks ? attempt(diskCounters, {}) : {}]);
  return { cpu: cpu(), network: net, disks, time: performance.now() };
}
// A PCI address in the one form `0000:01:00.0`, whatever tool gave it (`01:00.0` of lspci, `00000000:01:00.0` of nvidia-smi).
export function pciAddress(text) {
  const m = /^(?:([0-9a-f]{1,8}):)?([0-9a-f]{1,2}):([0-9a-f]{1,2})\.([0-7])$/i.exec(String(text ?? '').trim());
  return m ? `${parseInt(m[1] ?? '0', 16).toString(16).padStart(4, '0')}:${m[2].padStart(2, '0')}:${m[3].padStart(2, '0')}.${m[4]}`.toLowerCase() : undefined;
}
// The GPUs of a Linux machine: the cards `lspci -D -nn` lists, each with the telemetry `nvidia-smi` gave for it when it did
// (`--query-gpu=uuid,pci.bus_id,name,memory.used,utilization.gpu,temperature.gpu --format=csv,noheader,nounits`). A card is
// known by its PCI address, which the two have in common and which does not depend on whether the telemetry came.
export function linuxGpus(lspci, smi) {
  const telemetry = smi.split('\n').filter(Boolean).map(line => line.split(', ')).filter(f => f.length === 6).map(f => ({ uuid: f[0], pci: pciAddress(f[1]), name: f[2],
    memory: numeric(f[3]) === null ? null : numeric(f[3]) * 1024 ** 2, usage: numeric(f[4]), temperature: numeric(f[5]) }));
  const cards = lspci.split('\n').flatMap(line => {
    const m = /^(\S+)\s+(?:VGA compatible controller|3D controller|Display controller)[^:]*:\s*(.+)$/.exec(line);
    return m && pciAddress(m[1]) ? [{ pci: pciAddress(m[1]), name: m[2].replace(/\s*\(rev [0-9a-f]+\)$/i, '').replace(/\s*\[[0-9a-f]{4}:[0-9a-f]{4}\]/, '').trim() }] : [];
  });
  const rows = [...cards.map(c => ({ ...c, ...telemetry.find(t => t.pci === c.pci), name: telemetry.find(t => t.pci === c.pci)?.name || c.name })),
    ...telemetry.filter(t => !cards.some(c => c.pci === t.pci))];
  return rows.map(r => ({ id: r.pci ?? r.uuid, name: r.name || 'GPU', usage: r.usage ?? null, memory: r.memory ?? null, temperature: r.temperature ?? null }));
}
// The commands of a Linux machine's GPUs get less than the time of the probe, so that one that hangs fails alone, in time, and the other's
// answer (the cards, with their PCI addresses) is not lost with it.
export const GPU_COMMANDS = { lspci: ['lspci', ['-D', '-nn']],
  smi: ['nvidia-smi', ['--query-gpu=uuid,pci.bus_id,name,memory.used,utilization.gpu,temperature.gpu', '--format=csv,noheader,nounits']] };
export async function linuxGpuProbe(timeout, commands = GPU_COMMANDS, run = limited) {
  const budget = Math.max(1, Math.floor(timeout * 0.6));
  const [lspci, smi] = await Promise.all([commands.lspci, commands.smi].map(([command, args]) => attempt(async () => (await run(command, args, budget)).stdout, '')));
  return linuxGpus(lspci, smi);
}
export async function gpu(timeout) {
  if (mac) {
    // PerformanceStatistics is numeric; reading only it avoids copying the registry's binary device properties.
    const text = await run('/usr/sbin/ioreg', ['-r', '-c', 'IOAccelerator', '-l']);
    // Each object of the registry starts with its `id`, the accelerator's stable identity for as long as it is attached.
    return text.split(/^[ |]*\+-o /m).flatMap(object => {
      const match = /"PerformanceStatistics"\s*=\s*\{([^\n]+)\}/.exec(object);
      return match ? [{ match, hardwareId: /<class [^,]+, id (0x[0-9a-f]+)/i.exec(object)?.[1] }] : [];
    }).map(({ match, hardwareId }, index) => {
      const get = name => numeric(new RegExp(`"${name}"=(\\d+)`).exec(match[1])?.[1]);
      return { id: hardwareId, name: `GPU ${index + 1}`, usage: get('Device Utilization %'), memory: get('In use system memory'), shared: true, temperature: null };
    });
  }
  if (timeout && linux) return linuxGpuProbe(timeout);
  // The PCI address, else the UUID, else the device's own IDs: what stays with the card when another goes.
  return (await si.graphics()).controllers.map(g => ({ id: pciAddress(g.pciBus) ?? pciAddress(g.busAddress) ?? (g.uuid || [g.vendorId, g.deviceId].filter(Boolean).join('-') || undefined),
    name: g.model || 'GPU', model: [g.vendor, g.model].filter(Boolean).join(' '), usage: g.utilizationGpu,
    memory: g.memoryUsed === undefined ? null : g.memoryUsed * 1024 ** 2, temperature: g.temperatureGpu }));
}
export function batteryPower(text) {
  const raw = /"(?:InstantAmperage|Amperage)"\s*=\s*(-?\d+)/.exec(text)?.[1];
  const volts = numeric(/"Voltage"\s*=\s*(\d+)/.exec(text)?.[1]);
  // Discharging current is sometimes printed as an unsigned 64-bit integer; preserve its low bits before conversion.
  const amps = raw === undefined ? null : Number(BigInt.asIntN(64, BigInt(raw)));
  return amps !== null && Math.abs(amps) < 100000 && volts !== null ? Math.abs(amps * volts) / 1e6 : null;
}
async function battery() {
  const b = await si.battery();
  const result = { present: b.hasBattery, percent: b.percent, charging: b.isCharging, ac: b.acConnected, power: null };
  if (!result.present) return result;
  if (mac) {
    const text = await attempt(() => run('/usr/sbin/ioreg', ['-r', '-c', 'AppleSmartBattery', '-l']), '');
    result.power = batteryPower(text);
  } else if (linux) {
    const name = (await readdir('/sys/class/power_supply')).find(n => n.startsWith('BAT'));
    if (name) {
      const path = `/sys/class/power_supply/${name}`;
      const power = await attempt(async () => numeric((await read(`${path}/power_now`)).trim()));
      if (power !== null) result.power = power / 1e6;
      else {
        const [amps, volts] = await Promise.all(['current_now', 'voltage_now'].map(file => attempt(async () => numeric((await read(`${path}/${file}`)).trim()))));
        if (amps !== null && volts !== null) result.power = Math.abs(amps * volts) / 1e12;
      }
    }
  }
  return result;
}
async function fans() {
  if (!linux) return [];
  const entries = [];
  for (const hw of await readdir('/sys/class/hwmon')) {
    const dir = join('/sys/class/hwmon', hw), name = (await attempt(() => read(join(dir, 'name')), hw)).trim();
    for (const file of await readdir(dir)) if (/^fan\d+_input$/.test(file)) {
      const key = file.replace('_input', '');
      const rpm = await attempt(async () => numeric((await read(join(dir, file))).trim()));
      entries.push({ id: `${name}:${key}`, name: `${name} · ${key}`, rpm });
    }
  }
  return entries;
}
// The readings of the resource types that ask for them (`types`, metrics.mjs TYPES), each read only for those, once: those
// of counters over a two-second sample, the rest alongside it. Nothing runs in a timer loop.
export async function collect(types) {
  const wants = new Set(types), counted = { cpu: wants.has('cpu'), network: wants.has('network'), disks: wants.has('disk-io') };
  const details = Promise.all([wants.has('memory') || wants.has('swap') ? attempt(memory) : null, wants.has('disks') || wants.has('disk-io') ? attempt(volumes) : null,
    wants.has('temperature') ? attempt(() => si.cpuTemperature()) : null, wants.has('gpu') ? attempt(gpu, []) : [],
    wants.has('battery') ? attempt(battery) : null, wants.has('fans') ? attempt(fans, []) : []]);
  const timed = Object.values(counted).some(Boolean);
  const first = timed ? await sample(counted) : null;
  if (timed) await delay(2000);
  const last = timed ? await sample(counted) : null, seconds = timed ? (last.time - first.time) / 1000 : 0;
  const [mem, disks, temperature, gpus, batt, fan] = await details;
  const elapsed = timed ? last.cpu.total - first.cpu.total : 0;
  return { cpu: counted.cpu && elapsed > 0 ? (last.cpu.idle - first.cpu.idle) / elapsed : null, memory: mem,
    disks: disks?.map(d => ({ ...d, read: counted.disks ? rate(first.disks[d.device]?.read, last.disks[d.device]?.read, seconds) : null,
      write: counted.disks ? rate(first.disks[d.device]?.write, last.disks[d.device]?.write, seconds) : null })) ?? null,
    network: last?.network?.map(n => { const before = first.network?.find(b => b.id === n.id); return { ...n, down: rate(before?.read, n.read, seconds), up: rate(before?.write, n.write, seconds) }; }) ?? null,
    temperature: temperature?.main, gpus, battery: batt, fans: fan };
}
