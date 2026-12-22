// What the machine's processes are like: how many there are (every sample), and, only when asked, which of them use the most CPU.
// Only a process's short name is kept, as the kernel has it: never its command line or the path of its program.
import { execFile } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { platform } from 'node:os';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const exec = promisify(execFile);
const ps = async (columns, timeout = 4000) => (await exec('/bin/ps', ['-axo', columns], { timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } })).stdout;
const round = (value, digits) => Number(value.toFixed(digits));
// /proc counts CPU time and start times in USER_HZ, which the kernel fixes at 100 on every architecture Node.js runs on.
const HZ = 100;
export const TOP = 5;

// `ps -axo state=`: one line a process, `R…` for the runnable.
export function countStates(text) {
  const states = text.split('\n').map(line => line.trim()).filter(Boolean);
  if (!states.length) throw new Error('读不到进程列表');
  return { total: states.length, runnable: states.filter(state => state.startsWith('R')).length };
}
// Linux: the processes are the numbered directories of /proc; the runnable are the kernel's own count, which is of threads.
export function linuxCounts(names, stat) {
  const total = names.filter(name => /^\d+$/.test(name)).length, running = /^procs_running (\d+)$/m.exec(stat)?.[1];
  if (!total) throw new Error('读不到进程列表');
  return { total, runnable: running === undefined ? null : Number(running) };
}
export async function counts() {
  if (platform() === 'darwin') return countStates(await ps('state='));
  if (platform() === 'linux') return linuxCounts(await readdir('/proc'), await readFile('/proc/stat', 'utf8'));
  throw new Error('这个系统读不到进程数');
}

// Seconds of `[[dd-]hh:]mm:ss[.cc]`.
const seconds = text => { const [clock, days = 0] = text.split('-').reverse(); return clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0) + Number(days) * 86400; };
// `ps -axo pid=,%cpu=,time=,lstart=,ucomm=` in the C locale: the name is last, as it can have spaces.
export function parsePs(text) {
  return text.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+([\d.]+)\s+([\d:.-]+)\s+(\w{3} \w{3}\s+\d+ [\d:]{8} \d{4})\s+(.+?)\s*$/.exec(line);
    return m ? [{ pid: Number(m[1]), name: m[5], cpu: Number(m[2]), cpuSeconds: seconds(m[3]), startedAt: Date.parse(m[4]) }] : [];
  });
}
// `/proc/<pid>/stat`: the name is in parentheses and can have any character, so the fields are counted from the last one.
export function parseStat(text) {
  const open = text.indexOf('('), close = text.lastIndexOf(')'), fields = text.slice(close + 2).split(' ');
  const [utime, stime, start] = [fields[11], fields[12], fields[19]].map(Number);
  return open > 0 && close > open && [utime, stime, start].every(Number.isFinite) ? { pid: Number(text.slice(0, open)), name: text.slice(open + 1, close), ticks: utime + stime, start } : null;
}
async function readStats() {
  const pids = (await readdir('/proc')).filter(name => /^\d+$/.test(name));
  // One that ended meanwhile is not there any more.
  return (await Promise.all(pids.map(pid => readFile(`/proc/${pid}/stat`, 'utf8').then(parseStat, () => null)))).filter(Boolean);
}
// What each process used between two readings, as a share of one core. One not in the first (or another that took its PID) started since.
export function between(before, after, elapsed, bootSeconds) {
  const earlier = new Map(before.map(p => [`${p.pid}/${p.start}`, p.ticks]));
  return after.map(p => ({ pid: p.pid, name: p.name, cpu: Math.max(0, p.ticks - (earlier.get(`${p.pid}/${p.start}`) ?? 0)) / HZ / elapsed * 100,
    cpuSeconds: p.ticks / HZ, startedAt: (bootSeconds + p.start / HZ) * 1000 }));
}
// Node.js names its main thread `MainThread` on Linux, and so the process: that one is called by its program's file instead, when the
// system lets it be read (another user's is not).
export async function named(p, link = pid => readlink(`/proc/${pid}/exe`)) {
  if (p.name !== 'MainThread') return p;
  const file = await link(p.pid).catch(() => '');
  return file ? { ...p, name: basename(file.replace(/ \(deleted\)$/, '')) } : p;
}
async function linuxProcesses(window = 1000) {
  const boot = Number(/^btime (\d+)$/m.exec(await readFile('/proc/stat', 'utf8'))?.[1]);
  if (!boot) throw new Error('读不到开机时间');
  const before = await readStats(), from = performance.now();
  await sleep(window);
  const after = await readStats();
  return between(before, after, (performance.now() - from) / 1000, boot);
}

// The names are the processes' own to set: control characters are dropped, and the length is bounded.
const shown = p => ({ name: p.name.replace(/\p{Cc}/gu, '').trim().slice(0, 64) || '?', pid: p.pid, cpu: round(p.cpu, 1), cpuSeconds: round(p.cpuSeconds, 2),
  startedAt: Number.isFinite(p.startedAt) ? Math.round(p.startedAt) : null });
const most = (list, key) => list.filter(p => p[key] > 0).sort((a, b) => b[key] - a[key] || a.pid - b.pid).slice(0, TOP).map(shown);
export const rank = list => ({ byCpu: most(list, 'cpu'), byCpuTime: most(list, 'cpuSeconds') });

// The processes that use the most CPU now, and those that have used the most since they started: `{ byCpu, byCpuTime }`.
export async function hottest() {
  const list = platform() === 'darwin' ? parsePs(await ps('pid=,%cpu=,time=,lstart=,ucomm=')) : platform() === 'linux' ? await linuxProcesses() : null;
  if (!list) throw new Error('这个系统读不到进程的 CPU 占用');
  if (!list.length) throw new Error('读不到进程列表');
  const ranked = rank(list);
  if (platform() !== 'linux') return ranked;
  const [byCpu, byCpuTime] = await Promise.all([ranked.byCpu, ranked.byCpuTime].map(each => Promise.all(each.map(p => named(p)))));
  return { byCpu, byCpuTime };
}
