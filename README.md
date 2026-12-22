# machine-stats

Coda 的「机器负载」插件：在资源页展示 CPU、内存、磁盘、网络、温度、GPU、电池与风扇的读数，每样是一个资源类型（共 10 个）。
插件的源码、测试和版本在此维护，Coda 通过固定 Git 提交的 npm 依赖安装插件，也可以从本仓库单独更新插件。

## 安装与使用

在 Coda「设置 › 插件 › 机器负载」启用。需要 Coda 17 或更新（`engines.coda`）。
插件的记录命令 `scripts/resource.mjs` 把本机的读数写成 `coda/resource@1` 记录：每个类型一条，`key` 与 `spec.type` 是类型 ID，资源页只读这些记录。
Coda 在启动、插件安装或更新、设置改动、打开资源页与点「刷新」时运行它，一次读完全部类型：CPU、磁盘读写与网络速度取两秒采样窗口的平均值，其余当场读。
没有写 `every`：插件不定时采集，也没有常驻采样；读数是上一次运行时的，页面不打开、不刷新就不更新。
资源页工具栏的「显示的资源」里每个类型一个开关，保存在所看的机器上。资源页上没有「默认不显示」的写法，没选过的类型都显示；
所以从 2.1.0 起交换空间、磁盘读写、GPU、电池、风扇这 5 个也默认显示，在这里关掉即可（此前开过、关过的选择照旧保留）。

2.2.0 起插件另有一个模块（`main.mjs`），可选实现 `metrics/source@1`：装了「指标」插件（`metrics`）时，把这台机器登记成观测来源（`key` 为本机 ID 的小写），并在 `sample` 请求时给出读数：
CPU、内存、交换空间、每卷磁盘容量、GPU 与温度是当前值（`gauge`）；磁盘读写与默认网卡的收发是系统原始累计字节（`counter`），速率由 `metrics` 换算，这里不做差分。
`resetToken` 取开机标识（macOS `kern.boottime`、Linux `boot_id`，读不到则用本进程生成的固定值），网络再拼上默认网卡名。传感器读不到时 `quality` 为 `unsupported`、`value` 为 `null`，不写成零。
模块只在被请求时采集，不读写记录命令的任何东西；没装 `metrics` 时模块什么都不做。需要 Coda 17 或更新。

2.3.0 起另有 1、5、15 分钟负载、逻辑核数、进程数与可运行进程数。使用率到 100% 就封顶，负载对照核数能看出排队有多长。
可运行进程数在 macOS 上数的是进程，在 Linux 上是内核给的可运行线程数（`/proc/stat` 的 `procs_running`），两边不能直接比。

### CPU 高时是谁在占

采样发现整机 CPU 使用率到 85% 时，接着另量约 1 秒，记一份快照：这一秒里占用最多的 5 个进程，和启动以来累计 CPU 时间最长的 5 个（找单次占用不高、但一直空转的）。
每个进程只记程序名、PID、CPU 占用（单核为 100）、累计 CPU 时间与启动时间；程序名是内核记的短名（macOS 至多 16 字节、Linux 至多 15 字节；Linux 上自称 `MainThread` 的 Node.js 进程改用可执行文件的文件名），不记路径与命令行。

- 快照存在插件状态目录的 `hotspots.sqlite`，每分钟至多一份，保留 7 天、至多 2000 份（持续占满约可存 33 小时），不写进 `metrics`。过期的每小时清一次，插件重启后 CPU 一直不高也照样清。
- 触发和测量是两段时间：`at` 是触发它的那次采样的时刻，与 `metrics` 里 CPU 使用率那个点的时刻相同，查询按它筛选；`triggerUsage` 是那次的使用率（到 `at` 为止约 10 秒的平均）。
  `usage` 与各进程的占用都是之后 `from` 到 `to` 这一段的。`usage` 明显更低时，肇因可能已经结束，不在榜上。
- 整机计数在两次读进程表的外侧读，所以进程的用量都在 `from` 到 `to` 之内；读进程表花的时间里有些用量没计入，进程的占用会略偏低。
- 用协议 `machine-stats/hotspots@1` 的只读操作 `list` 按时间段查，会话里是同名的工具，只查快照所在的那台机器。
- 跟着 `metrics` 的采样走，没有自己的定时器：没装 `metrics` 就没有快照；没到门槛时不取进程的占用。采样之间一闪而过的高占用可能记不到。
- 查出来是空的不等于 CPU 不高：离上一份不到一分钟、采集失败、已过期也会是空的，CPU 是否高看 `metrics` 的使用率。
- 不知道进程属于哪个 Coda 会话或流程。

支持依赖包插件的 Coda 版本，可在插件菜单里「检查更新」，更新或回退独立于 Coda 发版。
旧版 Coda 若尚未登记本仓库来源，会拒绝安装同名外部插件，需要先更新 Coda。

| 类型 ID | 类型 | 内容 |
| --- | --- | --- |
| `cpu` | CPU | 空闲比例 |
| `memory` | 内存 | 可用 / 总量 |
| `swap` | 交换空间 | 已用 |
| `disks` | 磁盘 | 每个卷一行：可用 / 总量 |
| `disk-io` | 磁盘读写 | 每个卷一行：读取、写入速度（所在物理磁盘的） |
| `network` | 网络 | 每个普通网卡一行：下载、上传速度（隧道、网桥等不列） |
| `temperature` | 温度 | CPU 温度 |
| `gpu` | GPU | 每个 GPU 一行：使用率、显存（或共享内存）已用、温度 |
| `battery` | 电池 | 电量、状态、功率 |
| `fans` | 风扇 | 每个风扇一行：转速 |

容量条均表示剩余量。CPU、内存、磁盘、磁盘读写与网络读不到时显示「暂不可读」；这台机器没有的传感器或部件（温度、GPU、电池、风扇、交换空间）不写这个类型的记录，
资源页与「显示的资源」里都没有它（写成空数组的话，「显示的资源」仍会列出一个没有内容的开关）。所以一台机器上的记录可以少于 10 条，如没有电池与风扇读数的台式机。
不把未知值当作零，不尝试提权。

- macOS：内存按活动监视器的已使用内存口径计算；磁盘略过系统辅助卷与模拟器镜像，读写速度属于所在物理磁盘。
- Linux：内存可用读取 `MemAvailable`，传感器与风扇读取系统暴露的接口。
- GPU、电池、温度与风扇取决于系统和硬件支持；macOS 未暴露的温度、风扇读数不会额外探测。

## 开发与验证

需要 Node.js 24 或更新版本。

```sh
npm ci --ignore-scripts
npm test
npm run sample
```

`sample` 运行记录命令，打印这台机器的 `coda/resource@1` 记录（`[{ "key": …, "spec": … }]`）；它不需要运行 Coda 后端。
`scripts/observe.mjs` 与 `main.mjs` 是上面的 `metrics/source@1` 实现，`scripts/processes.mjs` 读进程，`scripts/hotspots.mjs` 存取快照。`scripts/collect.mjs` 负责系统采集，`scripts/metrics.mjs` 将读数转换为记录，`scripts/resource.mjs` 是清单 `contributes.records` 里的记录命令。
单元测试覆盖计数器增量、缺失读数、macOS 内存、卷发现、APFS 磁盘归属、电池功率，以及十个类型的记录；记录的校验用协议包（`@coda-console/protocol/validate`）里宿主校验记录的那一份：
协议 schema、`spec.type` 与 `key` 相同、单条不超过 64 KiB。入口测试按宿主运行记录命令的方式真实读取当前机器。
Coda 宿主的 `coda plugin check .` 查清单并运行一次记录命令。
GitHub Actions 在 macOS 与 Linux 运行这些检查。Coda 的资源页渲染、显示的资源与安装更新仍在 Coda 仓库验证。

## Coda 的依赖引用

Coda 的 `backend/package.json` 只需将本仓库作为 npm 依赖，并固定完整提交号：

```json
{
  "dependencies": {
    "machine-stats": "git+https://github.com/coda-console/machine-stats.git#<40 位提交号>"
  }
}
```

`npm ci` 获取插件与依赖；Coda 的通用插件加载器读取包里的 `contributes`，在首次遇到时默认启用，并保留用户之后的卸载选择。
Coda 仓库不保存本插件的源码、测试或专属加载逻辑。`files` 只打包运行脚本，测试与 CI 在此仓库维护。

先在本仓库修改、测试、合并，再更新 Coda 的依赖提交与 npm 锁文件。通过插件菜单单独更新时，Coda 从此公开仓库安装对应提交，并使用通用版本切换与回退机制。

插件 ID `machine-stats` 与资源类型 ID（`cpu`、`memory`、`swap`、`disks`、`disk-io`、`network`、`temperature`、`gpu`、`battery`、`fans`）保持稳定：Coda 按类型 ID 记住每台机器显示哪些。
2.0.0 之前按指标逐项选择的「显示指标」设置（`machine-stats.display`）不再读。
2.1.0 起资源不再写在清单的 `contributes.resources` 里，也没有按类型的面板命令（`stats.mjs <类型>`）；Coda 的资源页只读记录，仍写 `contributes.resources` 的插件会被判需要更新。
