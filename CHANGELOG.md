# 改动记录

本文件记录 LTFG-VK（原 LSFGManager）每个版本的变更。- 日常迭代直接在 main 上提交，不另开分支。

## [1.0.6] - 2026-12-24

### 一、脏配置不再把整份设置读挂

- 现象：手工改过 `games.json`（或被别的工具写坏一个字段）之后，面板里所有游戏和默认配置一起消失，只能删文件重来。
- 原因：`_norm_entry()` 对每个字段直接 `int()` / `float()`，一个 `"abc"`、一个 `null`、一个对象就能抛异常；外层 `_load_store()` 一抛，`get_status` / `list_game_configs` / 启动器全部失败。而 `_write_layer_conf()` 又是「先读再写」，读失败时会把默认值写回去，把用户已经存好的每游戏配置一次性抹平。
- 改动：新增 `_num(value, cast, lo, hi, dflt)`（转不成数就退默认值、绝不抛）与 `_intish()`（`"144.9"` 也收）；`_norm_entry()`、`_layer_profile()` 全部改走它们。`_load_store()` 对 games 里每一条单独 `try/except`，一条坏数据只丢这一条，不连累 default 和其它游戏。
- 验证：桩测里塞入非 dict、`"3"`、`"0.55"`、`"144.9"`、越界值、空条目混合，能正常读出 default + 正常游戏，坏条目被跳过；`"144.9"` 钳到 240。

### 二、拖滑块不再每帧写盘

- 现象：拖 Flow / 锁帧滑块时，后端每收到一个 `onChange` 就重写一次 `games.json` 和 `lsfg.toml`；层用 inotify 盯着 `lsfg.toml`，于是整场拖动一直在 reload profile，游戏里正好在编译着色器就掉帧。
- 原因：`save()` 直接 `setDefaultConfig` / `setGameConfig`，没有合并也没有节流；后端 `set_*_config` 本身是合并更新（`cur.update(config)`），发增量是安全的。
- 改动：`save()` 把增量攒进 `pending` ref（带 `target` key，同一目标合并），停了 700ms 才发一次；界面本地先变，滑块依旧跟手。删配置前先 `clearTimeout` 并清掉 `pending`，否则 700ms 后那份配置又被写回来。
- 验证：`tsc --noEmit` 干净；`pnpm run build` 产物 21464B。

### 三、锁帧上限前后端对齐到 240

- 现象：后端 `_norm_entry()` 允许 `lock_fps` 到 240，滑块最大只能拉到 120；手改 json 到 200 再开面板，拖一下就被带回头。
- 原因：前端 `SliderField max={120}` 与后端钳位值不一致（早期按 120 写的，后端后来放宽没同步）。
- 改动：前端滑块 `max` 改 240，与 `_norm_entry()` 的 `(0, 240)` 一致；默认仍是 0（不限帧）。
- 验证：后端收 240 保留 240，收 999 钳回 240。

### 四、删三处死代码

- `CONF = …/conf.toml`：自「层 profile 改由插件自己的 `lsfg.toml` 提供」后已无任何引用。
- `_conf_summary()`：读的是 `CONF`（用户 `~/.config/lsfg-vk/conf.toml`），而插件早已写自己的 `LAYER_CONF`，展示的从来不是实际生效的值；`get_status()` 返回的 `config` 字段前端也不用。
- `Plugin.open_ui()`：拉 `lsfg-vk-ui` 的入口，前端从 1.0.5 起不再调用（HUD 整块撤掉后没人用）。
- 验证：桩测断言这三者已不存在、`get_status` 返回里没有 `config`。

## [1.0.5] - 2026-12-24

### 一、修修：async 里不要跑同步阻塞活

- 现象：点「安装」期间整个面板卡死（连「刷新」都点不动），`get_status` 一进去就卡好几秒。
- 原因：`get_status` / `install_lsfg` / `get_launcher` 都是 `async`，但函数体里直接 `subprocess.run(healthcheck, timeout=25)`、`urlopen(timeout=120)`、读 16MB 二进制、写文件，全是同步阻塞。Decky 插件后端是单事件循环，一卡全卡。
- 改动：三处统一改成 `await asyncio.to_thread(同步函数)`；前端安装结果改成在面板里直接展示安装日志与失败原因（以前只进后端日志，看不到）。

### 二、install.sh 不再装到 /root

- 现象：用 sudo 跑 `install.sh` 时，文件被装到 `/root/.local/...`，普通用户根本看不到。
- 原因：脚本里直接用 `$HOME`，sudo 下它是 `/root`。
- 改动：用 `SUDO_USER` 反查真实家目录（`getent passwd "$SUDO_USER"` 的第六列），只在这两个值都拿不到时才退回 `$HOME`；装完把插件目录 `chown` 回 `SUDO_USER`。

### 三、解包不再有路径穿越口子

- 现象：以前先把成员名 `lstrip` 掉前导 `/`，再用另一个名字写盘——校验的名字和实际写的路径不是同一个，而且没有拦符号链接，先放一个指向 `/etc` 的链接、再用后面的成员穿过它写就能越界。
- 改动：`_safe_members()` 逐个校验：拒绕对路径、拒 `..`、只接受普通文件（符号链接 / 硬链接 / 设备 / FIFO 一律拒），校验用的就是后面真正写盘的那个 `realpath`，必须落在目标根目录下；`_extract_release()` 只写这些校验过的普通文件，新建的目录也 `chown` 回用户。

### 四、版本下限 2.1.0（不降级）

- 现象：构建站偶尔会把低版本挂成 latest，或装了旧包后层与 CLI 版本不一致，插件生成的 profile（`version = 2` + `[[profile]]`）在旧层上不生效。
- 改动：`MIN_LSFG_VERSION = "2.1.0"`。安装前先看构建站给出的版本，低于下限直接中止（不下载）；装完实测层版本低于下限，就用安装前的备份回滚到原版本；`get_status` 返回里带 `min_version` / `outdated`，低于下限时排到提示第一条。

### 五、面板信息只认读到的值

- 现象：UI 版本号以前是「离屏起一个 Qt 进程抓首行」，Qt 起不来就挂到超时；抓不到时又把层版本当 UI 版本静默返回，面板显示一个看起来「确认过」的假版本。
- 改动：`_ui_version()` 改成直接读二进制里 `Running lsfg-vk-ui version` 后面的版本字面量（毫秒级），结果按 `(mtime, size)` 缓存；读不到时返回 `{version: 层版本, source: "inferred"}`，前端据此显示琥珀色「（推断）」。

### 六、激活面板不再重写层配置

- 现象：每开一次 QAM 面板都会重写 `lsfg.toml`，层 reload 一遍 profile（游戏中就是一次卡顿）；而且 `_load_store()` 一抛异常，`get_launcher` 整体失败，前端拿到 `token=null` 把整块配置区灰掉。
- 改动：`get_launcher` 只在 `lsfg.toml` 还不存在时补一份默认的（内容相同则写入函数自己不写）；任何一步出错只记日志，令牌照旧返回，启动器文件已存在时还附一个 `warning` 而不是把面板搞灰。

### 七、HUD 整块撤除（交回 Steam 自带的）

- 过程：先做过「四档 steam/auto/plugin/off + 探针 + 每配置一份 mangohud 配置」，嫌「逻辑过于复杂、边缘功能、中间那么大一个按钮、还进每游戏配置」；退回「一份配置 + 面板最末一个无说明按钮」。实测 `vkcube` + `mangohudctl` 后发现：MangoHud 自身能画，但 `mangohudctl` 对已经跑起来的实例完全无效（`set no_display 1` 不消失、`0` 不出现，加 `control=mangohud` 也一样，退出码恒 0 无法识别失败）。
- 结论：拉不起崩溃的 HUD，那就不留这个按钮，也不注入 `MANGOHUD=1`。日志前缀 `lsfg-manager` 也统一改回 `LTFG-VK`。

## [1.0.3] - 2026-12-24

### 一、安装失败要说清楚原因

- 现象：点「安装 / 修复 lsfg-vk」后按钮从「安装中…」变回来，成功或失败都看不出来（后端只往插件日志里写）。
- 原因：前端 `install()` 只判断 `r.ok`，从来没展示 `log` / `error`，而 `_install_payload()` 早就把每一步都记在 `log` 里了。
- 改动：`install()` 收集 `log` 与 `error`，按钮下方用可滚动小字区直接展示「安装失败：…」+ 逐步日志（最后一步通常就是失败原因）。

### 二、开面板不再重写用户的 lsfg.toml

- 现象：只要打开过 QAM 面板，`~/.config/lsfg-vk/conf.toml` 就会被重写成插件生成的 profile（用户的 `log_level` 等手改项被冲掉）。
- 原因：`get_launcher()` 每次都被前端在面板挂载时调一次，而它无条件 `_write_layer_conf()`。
- 改动：改成只在层配置**不存在**时补建一份；内容相同则写入函数自己不写（它本来就有比对）。`get_launcher` 里任何一步出错也只记日志，不影响启动器令牌返回。

### 三、UI 版本号不再只是「看起来对」

- 现象：面板里 UI 版本永远和层版本一模一样，即使 UI 实际是旧版。
- 原因：`_ui_version()` 的退路是「拿层版本当 UI 版本」，且这个值在展示上和真读到的版本没区别。
- 改动：退回 `{version, source}`：`source="binary"` 是从二进制读到的，`source="inferred"` 是按「同包发布」推的；前端对 `inferred` 显示琥珀色 +「（推断）」，不再当确认过的版本显示绿勾。

## [1.0.2] - 2026-12-24

### 一、给 lsfg-vk 定一个不能破的版本下限

- 现象：插件生成的 profile 是 `version = 2` + `[[profile]]` 格式，旧层（1.x）不认识，装完看着成功、实际不插帧；构建站偶尔也会把低版本挂成 latest。
- 改动：`MIN_LSFG_VERSION = "2.1.0"`（本机实测可用、也是我们 profile 格式依赖的最低版）。三道关：安装前看构建站版本低于下限直接中止（不下载）；装完实测层版本低于下限则用安装时的备份回滚；`get_status` 返回 `min_version` / `outdated`，低于下限时提示排第一条。

## [1.0.0] - 2026-12-19

- 插件改名 LSFGManager → LTFG-VK：设置目录从 `homebrew/settings/LSFGManager` 迁移到 `homebrew/settings/LTFG-VK`，只补缺失文件，不覆盖已有配置。
- 启动项令牌统一为 `~/.local/bin/lsfg-run %command%`，倍率 / Flow / 锁帧全在每游戏配置里
- `games.json` 升级为 `{version: 2, default, games}`，`default` 兑底未单独配置的游戏
- 面板：配置下拉枚举全部已保存配置（包括没在跑的游戏）、显式「为当前游戏保存配置」、删除只作用于当前选中项、默认项不可删
- 层配置改由插件自己写 `settings/LTFG-VK/lsfg.toml`（层 inotify 热载），不再碰用户 `~/.config/lsfg-vk`
- `install.sh`：tar 只接受普通文件、逐项校验真实落盘路径（防路径穿越 / 符号链接越界）
- `install_lsfg` / `get_status` / `get_launcher` 改走 `asyncio.to_thread`，不再阻塞 Decky 事件循环

## [0.1.0] - 2026-12-17

- 首个可用版：依赖检测、一键安装 lsfg-vk、按游戏倍率 / Flow、`DXVK_FRAME_RATE` 锁基础帧
- 层配置由插件生成（`lsfg.toml`），游戏启动项里只有一个 `lsfg-run` 包装器
