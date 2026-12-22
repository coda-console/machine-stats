// 机器负载的模块：可选实现 `metrics/source@1`。装了 `metrics` 时，把这台机器登记成一个观测来源，并按 `sample` 的请求给出读数；
// 没装就什么都不做。采样发现 CPU 很忙时，另记一份占用最多的进程（scripts/hotspots.mjs），经 `machine-stats/hotspots@1` 查。记录命令（scripts/resource.mjs）不受影响，两者互不读写对方的任何状态。
import { hostname } from 'node:os';
import { Hotspots } from './scripts/hotspots.mjs';
import { createSampler } from './scripts/observe.mjs';

const SOURCE = 'metrics/source@1', MACHINE = 'coda/machine@1', HOTSPOTS = 'machine-stats/hotspots@1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const report = what => error => console.error(`机器负载：${what}：${error?.message ?? error}`);
let disposables = [];

// `sampler`、`hotspots`、`retryDelays`、`timers` 只为测试里换掉真实采集与重试间隔；重试间隔依次递增，用完后一直取最后一个。
export async function activate(coda, { sampler = createSampler(), hotspots = new Hotspots({ dir: coda.plugin.state }), retryDelays = [2000, 4000, 8000, 15000, 30000], timers = { setTimeout, clearTimeout } } = {}) {
  let machine = null, status = { state: 'idle', lastSampleAt: null }, stopped = false, publishing = null, queued = false;
  // `machine` 是期望登记的本机；`unpublished` 表示最近一次 `replace` 失败、宿主还没收下当前期望的记录，此时同一台机器的事件也要再发，否则靠退避定时器再发。
  let unpublished = false, failures = 0, retryTimer = null;

  disposables.push({ dispose() { stopped = true; timers.clearTimeout(retryTimer); retryTimer = null; } });
  const publish = () => {
    if (stopped) return Promise.resolve();
    if (publishing) { queued = true; return publishing; }
    publishing = (async () => {
      do {
        queued = false;
        if (stopped) break;
        const items = machine ? [{ key: machine.id, spec: { objectId: `coda://machines/${machine.id}`, name: machine.name, sourceType: 'machine', intervalSeconds: 10 }, status }] : [];
        try {
          await coda.replace(SOURCE, items);
          unpublished = false; failures = 0; timers.clearTimeout(retryTimer); retryTimer = null;
        } catch (error) {
          report('登记观测来源失败')(error);
          unpublished = true;
          if (!stopped && !retryTimer) {
            retryTimer = timers.setTimeout(() => { retryTimer = null; publish(); }, retryDelays[Math.min(failures++, retryDelays.length - 1)]);
            retryTimer.unref?.();
          }
        }
      } while (queued);
    })().finally(() => { publishing = null; });
    return publishing;
  };

  const apply = entry => {
    if (!entry || typeof entry.id !== 'string' || !UUID.test(entry.id)) return;
    const next = { id: entry.id.toLowerCase(), name: (typeof entry.spec?.name === 'string' && entry.spec.name.trim() || hostname() || 'machine').slice(0, 128) };
    if (!unpublished && machine?.id === next.id && machine.name === next.name) return;
    machine = next;
    publish();
  };

  try {
    disposables.push(coda.handle(SOURCE, 'sample', async () => {
      try {
        const { samples, observedAt } = await sampler.sample();
        status = { state: 'ok', lastSampleAt: observedAt };
        publish();
        // 不等它：取进程快照不拖慢这次采样。
        hotspots.offer(samples.find(s => s.seriesId === 'cpu.usage')?.value ?? null, observedAt);
        return { samples };
      } catch (error) {
        status = { state: 'error', lastSampleAt: status.lastSampleAt, error: String(error?.message || error || 'unreadable').slice(0, 500) };
        publish();
        throw error;
      }
    }));
  } catch (error) {
    if (error?.code === 'not_found') return;
    throw error;
  }

  disposables.push({ dispose() { hotspots.close(); } });
  disposables.push(coda.handle(HOTSPOTS, 'list', input => hotspots.list(input)));
  // 查不了快照不该挡住采样：发布失败只记日志，下次激活再发。
  await coda.put({ kind: HOTSPOTS, key: 'local' }, { spec: { name: '高占用进程' } }).catch(report('发布高占用进程的记录失败'));
  if (stopped) return;

  apply((await coda.list(MACHINE, { scope: 'local' })).find(entry => entry?.local));
  const watch = await coda.watch(MACHINE, ({ type, entry }) => {
    if (stopped || entry?.local === false) return;
    if (type !== 'DELETED') return apply(entry);
    if (machine && entry?.id?.toLowerCase() === machine.id) { machine = null; publish(); }
  }, { scope: 'local' });
  disposables.push(watch);
  if (stopped) watch.dispose();
}

export function deactivate() {
  for (const disposable of disposables) disposable.dispose();
  disposables = [];
}
