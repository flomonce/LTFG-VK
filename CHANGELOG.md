# 改动记录

本文件记录 LTFG-VK 的对外改动。格式参考 [Keep a Changelog](https://keepachangelog.com/)，版本号按语义化版本。

## [1.0.7] - 2026-12-24

### 新机器上「修复 lsfg-vk」必然失败：没有 CA 证书

- **现象**：在另一台 Bazzite 上新装插件后，点「安装 / 修复 lsfg-vk」每次都失败，面板上只看到「安装失败」，日志里是一串 traceback；同一台机器上用 `curl`、用系统 `python3` 访问 `https://builds.lsfg-vk.dev/` 都是 200。
- **原因**：Decky 的插件后端跑在 PyInstaller 冻结的 Python 里，`ssl.get_default_verify_paths()` 指到打包目录里并不存在的 CA，于是任何 https 请求都抛 `CERTIFICATE_VERIFY_FAILED: unable to get local issuer certificate`。`urllib` 默认走这套，所以插件一联网就死；而系统 `python3` / `curl` 用的是 `/etc/pki/...` 下的真 CA，所以从外面看一切正常。
- **改动**：新增 `_ssl_context()`：先试 `certifi`，再按顺序探测 `CA_CANDIDATES`（`/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem`、`/etc/pki/tls/certs/ca-bundle.crt`、`/etc/ssl/certs/ca-certificates.crt`、`/etc/ssl/cert.pem`）取第一个能用的 CA 文件建上下文；`_latest_release()` 与下载统一走新的 `_urlopen()`。新增 `_explain_error()`：证书类错误直接翻成「HTTPS 证书校验失败（当前 Python 找不到系统 CA 证书）」而不是丢一串 traceback 给用户。
- **验证**：把 `SSL_CERT_FILE` / `SSL_CERT_DIR` 指到不存在的路径来复现冻结环境——不打补丁的代码报 `CERTIFICATE_VERIFY_FAILED`，打补丁后报 `using ca bundle /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem` 并成功取到索引；随后在同一环境下真实跑完 `_install_payload()`：下载 611.2 KB、解压 8 项、UI/CLI 均 2.1.0。

### 层起不来说清楚原因

- **现象**：层装好了，但面板里 `层=?`，healthcheck 里只有一句 `Unable to locate lsfg-vk.dll`，看不出下一步该干什么。
- **原因**：Lossless Scaling 在 Steam 上要切到测试分支 `lsfg-vk` 才会有 `lsfg-vk.dll`；正式分支只有 `Lossless.dll`，层初始化直接失败，版本自然读成 `(unknown)`。
- **改动**：`_health()` 发现 healthcheck 输出里出现 `Unable to locate lsfg-vk.dll` 时，往提示里加一条「把 Lossless Scaling 切到测试分支 lsfg-vk 并更新，再重进游戏」；`_lossless_status()` 里 `lsfg-vk.dll 缺失` 的注解也改成同一句话，不再是含糊的「不是 vk 分支」。

## [1.0.6] - 2026-12-24

### 配置更耐操、写盘更克制、锁帧上限对齐

- **修复：`games.json` 里一条脏值会把整份配置读废**
  - 现象：手改过 `games.json`（比如 `"multiplier": "abc"`、`"flow": null`）之后，面板上的倍率 / Flow / 锁帧全回落成默认值，看起来像“配置全丢了”。
  - 原因：`_norm_entry()` 直接用 `int()` / `float()` 硬转，一个脏字段就抛，`_load_store()` 整份失败。
  - 改动：新增 `_intish()` / `_num()`，转不成数一律退回该字段默认值、再夹到合法区间（`144.9`、`"144.9"` 这种也能吃下）；`_load_store()` 逐条 try/except，单条坏数据只丢自己，不连累 `default` 和其它游戏；`_layer_profile()` 也走同一套兜底，脏值不再把 profile 生成炸掉。
  - 验证：脏字段回默认、`"3"` / `"0.55"` / `"144.9"` 正常解析、越界夹紧、非 dict 条目存活；混一条脏数据的 `games.json` 里 `default` 与正常游戏照常读出，脏条目被规整而不是丢弃，空条目忽略。

- **修复：拖滑块时每帧都落盘，lsfg-vk 层被反复 reload**
  - 现象：在面板上拖 Flow / 倍率，游戏里一顿一顿的。
  - 原因：`onChange` 每帧触发一次保存（原来 220ms 防抖），每次保存都翻新 `lsfg.toml`，而层用 inotify 盯着这个文件，于是连续重载 profile。
  - 改动：增量先进 `pending` ref 合并（同一目标下累加；后端本来就是合并更新，发增量安全），停止 700ms 后才真正写一次；删配置前先掐掉未落盘的增量，免得删完又被写回来；跨配置切换时增量带着自己的 appid，不会写到别人身上。
  - 验证：`tsc --noEmit` 无错，`pnpm run build` 通过。

- **修复：锁帧上限前端 120 / 后端 240 不一致**
  - 现象：144Hz / 165Hz 屏在面板上根本设不到原生帧率，拖到底也只有 120。
  - 改动：前端滑块 `max` 改为 240（步进仍是 1），与后端夹取范围一致。
  - 验证：后端接受 240、大于 240 夹回 240；前端 `max=240`。

- **清理：三处死代码**
  - `_conf_summary()`：读的是 `~/.config/lsfg-vk/conf.toml`，不是插件自己用的 `lsfg.toml`；前端从 1.0.3 起就不再展示 `config` 字段。整块删除，`_status_payload()` 不再返回 `config`。
  - `CONF` 常量随 `_conf_summary()` 一起删除。
  - `Plugin.open_ui()`：用 `basename(USER_HOME)` 当用户名、硬编码 `DISPLAY=:0`，Wayland 下必失败，而且前端从来没有调用入口。

## [1.0.5] - 2026-12-24

### HUD 整块撤掉：不再和 Steam 抢这份活

- **现象**：1.0.3 及以前，启动器只要接管了游戏就注入 `MANGOHUD=1` + `MANGOHUD_CONFIGFILE=<插件配置>`，屏幕上等于多出一套 HUD；本意只是"Steam 自带的叠加层偶尔进游戏起不来时，有个替补"。
- **试过的两条路，都没成立**：
  - 按游戏分档 + 自动判定（`steam` / `auto` / `plugin` / `off` + 启动器决策探针 + 每配置一份 `mangohud-<key>.conf`）。`auto` 依赖"Steam 是否给游戏进程设了 `MANGOHUD`""`mangoapp` 是否可见"，两个信号都不可靠，结构也过重，已回退。
  - 单个「拉起 HUD」按钮调 `mangohudctl set no_display 0/1`。实测对本机运行中的 MangoHud 实例**无效**：可见状态 `set no_display 1` 不消失、隐藏状态 `set no_display 0` 不出现，配置里补 `control=mangohud` 也一样。同时 `mangohudctl` 只有参数写错才返回非 0，成功与"没送到"都是 0，插件无法识别失败——留着就是点了没反应还不报错的按钮。
- **现在**：
  - 启动器只注入 lsfg-vk / 锁帧相关变量，**不再碰 `MANGOHUD`**；HUD 完全由 Steam 的 mangoapp + MangoHud 负责。
  - 后端删除 `set_hud`、`mangohud.conf` 的写入与读取、`_hud_visible`、`get_game_config` / `list_game_configs` 里的 `hud` 字段，启动器模板不再需要 `MGR_DIR` 参数；老设置目录迁移列表里也去掉了 `mangohud.conf`。
  - 面板删除 HUD 区块与按钮，`games.json` 里残留的 `hud` 字段会在下次保存时自然消失。
  - 设置目录里已存在的 `mangohud.conf` 不再被读写；想继续用那套样式可以手动放到 `~/.config/MangoHud/`。
- **验证**：桩环境下启动器输出只剩 `LSFGVK_CONFIG` / `LSFGVK_PROFILE` / `DXVK_FRAME_RATE` / `VKD3D_FRAME_RATE`（无 `MANGOHUD`）；`get_game_config`、`list_game_configs` 不再返回 `hud`；`Plugin.set_hud` 已移除；`python3 -m py_compile`、`tsc --noEmit`、`pnpm run build` 均通过。
- **版本说明**：`1.0.4` 只在开发机上装过、没有发布（就是上面那条"档位 + 按钮"的路线），因此这里直接跳到 `1.0.5`。

## [1.0.3] - 2026-12-24

### 面板会说人话了：安装结果不再被吞、启动器读写分离、UI 版本不再冒充

- **修复：安装失败被静默吞掉**
  - 现象：点「安装 / 修复 lsfg-vk」后按钮从“安装中…”变回原样，面板上没有任何变化。1.0.2 加了版本下限之后更糟——被下限拦下来的安装等于完全无声。
  - 原因：前端 `install()` 只有一句 `await installLsfg()`，把后端返回的 `{ok, log, error}` 整个丢掉，失败时唯一的痕迹是后端日志。
  - 改动：捕获返回值。成功时把逐条进度（目标包、下载量、解压项数、安装后各组件版本）显示在按钮下方；`ok=false` 时用红字显示「安装失败：原因」，并保留已产生的日志。
  - 验证：`pnpm run build` 通过，`tsc --noEmit` 无错。

- **修复：打开面板就重写 `lsfg.toml`，触发层 reload**
  - 现象：每开一次 QAM 面板，层就 reload 一遍全部 profile；游戏正在跑的时候撞上编译着色器会掉帧。
  - 原因：`_launcher_payload()` 第一句是无条件 `_write_layer_conf()`，而前端挂载面板时就会调 `get_launcher`。更麻烦的是 `_load_store()` 一旦抛异常（例如 `games.json` 里被写进脏值），`get_launcher` 返回 `token: null`，前端据此把整个面板置灰。
  - 改动：`get_launcher` 只在层配置**不存在**时补一份默认的；`_write_layer_conf()` 增加“内容相同就不写”，并且 `store` 读不出来时宁可不动文件——不用默认值把用户的每游戏配置覆盖掉；`get_launcher` 出错时若启动器文件已存在，仍返回令牌并附 `warning`，不再让面板整体失效。
  - 验证：连续 3 次 `_launcher_payload()`，`lsfg.toml` 的 mtime / inode / 内容全部不变；删掉文件后会被补回且含 default profile；`games.json` 写入 `multiplier: "abc"` 后仍返回令牌且原配置未被覆盖；真正改配置时新 profile 正常写入。

- **修复：UI 版本靠猜，还可能冒充成确认过的版本**
  - 现象：面板显示 `UI 2.1.0 ✓`，但那个 2.1.0 可能只是“层是 2.1.0，UI 应该一样”的推测。
  - 原因：`_ui_version()` 从二进制里匹配版本字面量失败时，直接回退返回层版本，前端无从分辨真假。
  - 改动：`_ui_version()` 改为返回 `{version, source}`，`source` 区分 `binary`（真读到的）与 `inferred`（推断的）；`ui` 状态里新增 `version_source`。前端对推断值显示琥珀色 + 「（推断）」，完全读不到时显示「版本未知」，不再给绿勾。匹配正放宽到允许空格与对齐用的 NUL（实测排布为 `Running lsfg-vk-ui version \x002.1.0\x00`）。
  - 验证：真实 `~/.local/bin/lsfg-vk-ui` 判为 `2.1.0 / binary`；伪造一个不含版本字面量的二进制判为 `inferred`；UI 缺失时为 `None`。

- **说明**：锁帧（`DXVK_FRAME_RATE` / `VKD3D_FRAME_RATE`）按设计就是锁**真实渲染帧**（插帧前的基帧），输出帧 = 基帧 × 倍率，本次未改动其语义；前端滑块 120 与后端 240 的上限不一致仍留在待办里。

## [1.0.2] - 2026-12-24

### 锁定 lsfg-vk 版本下限 2.1.0，不再接受更低版本

- **背景**：插件生成的 profile 格式（`version = 2` + `[[profile]]` + `active_in` 占位）依赖 lsfg-vk 2.1.0 的解析行为。当前机器的层 / CLI / UI 均为 2.1.0（`lsfg-vk-cli healthcheck` 与二进制内字面量双向确认），低于这个版本不保证行为一致，因此把它写成硬下限。
- **改动**：
  - 新增常量 `MIN_LSFG_VERSION = "2.1.0"`、`_ver_tuple()` / `_below_min()`（版本串按段比较，`2.1.0-1`、`v2.1` 都能解析；解析不出时不判低，交给安装后校验）。
  - **安装前**：构建站解析出的版本低于下限时直接中止，连下载都不做，错误信息写明“不降级”。
  - **安装后**：实际层版本低于下限时，用安装前的备份回滚 CLI / UI / 层 `.so` / 层 json（`_backup_files` / `_restore_files`），并清空 health 与 UI 缓存重新检测，不留一个更旧的层在系统里。
  - **状态**：`layer` 新增 `min_version` / `outdated`；低于下限时在面板提示里置顶一条“低于插件要求的最低版，请升级（不会自动降级）”。
- **验证**：`2.1.0`/`2.1.1`/`2.10.0` 判为达标，`2.0.9`/`1.9.9` 判为低；构建站给 `2.0.9` 时中止且下载次数 0；包版本未知但装完是 `2.0.0` 时四个文件完整回滚为原内容；`2.2.0` 正常安装并在日志里打印下限。真实环境检测：层 2.1.0 / CLI 2.1.0 / UI 2.1.0，`outdated=false`。

## [1.0.1] - 2026-12-24

代码审查后的第一轮修复。只动后端与安装脚本，前端 `src/` 与 `dist/` 未改，升级不需要重新构建。

### 修复

#### 1. 后端在 async 入口里跑同步阻塞活，开面板 / 安装时整个插件卡住

- **现象**：打开 QAM 面板要等 1~25 秒才有内容；点「安装 / 修复 lsfg-vk」期间，面板里其他按钮（刷新、HUD 拉起/收起）完全没反应。
- **原因**：`get_status` / `install_lsfg` / `get_launcher` 都声明成 `async def`，但函数体是纯同步的：`lsfg-vk-cli healthcheck` 子进程最长 25 秒、下载 release 最长 120 秒、每次读 UI 二进制 16MB。Decky 每个插件后端只有一个事件循环，同步调用会把该插件的所有 callable 一起堵死。
- **改动**：同步逻辑抽成模块级 `_status_payload()` / `_install_payload()` / `_launcher_payload()`，三个入口改为 `await asyncio.to_thread(...)`；`_ui_version()` 增加 `(mtime_ns, size)` 缓存，安装成功后连同 health 缓存一起失效，不再每次开面板重读 16MB。
- **验证**：桩环境把 `_health` 换成 sleep 1s 并在一次 `get_status` 里调用两次，总耗时 2.0s，期间独立 tick 任务执行 40 次（说明事件循环未被占用）。

#### 2. `sudo ./install.sh` 会把插件装到 `/root/homebrew/plugins`

- **现象**：按 README 执行 `sudo ./install.sh` 后，Decky 里没有出现插件。
- **原因**：脚本用 `$HOME` 拼目标路径，而 `sudo` 默认把 `HOME` 重置为 `/root`，于是 `DEST=/root/homebrew/plugins/LTFG-VK`；复制和 `systemctl restart` 都成功，所以看起来“装好了”。
- **改动**：目标用户改为 `SUDO_USER`（没有则取当前用户），再用 `getent passwd` 反查家目录；非 root 直接报错退出，查不到家目录时提示用 `DEST=` 显式指定；安装完成时打印目标路径与目标用户。
- **验证**：`HOME=/root SUDO_USER=rog` 下解析为 `/home/rog/homebrew/plugins/LTFG-VK`；`bash -n` 通过；实际安装落在 `/home/rog/homebrew/plugins/`。

#### 3. 以 root 解压 release 包时存在路径穿越与符号链接穿透

- **现象**：无外部触发，属于潜在风险——插件以 root 身份从网络取 tar.xz 并解压到 `~/.local`。
- **原因**：原 `_safe_members()` 用 `name.lstrip("./")` 做校验，但真正落盘用的是 `tf.extract(m, LOCAL_PREFIX)` 里的**原始** `m.name`。`./../../etc/x` 经 lstrip 变成 `etc/x` 通过校验，extract 仍按 `../..` 解析，可越界写；同时没有过滤 tar 里的 symlink / hardlink / 设备节点，可用“先放链接再穿透写”的方式写到任意路径。
- **改动**：`_safe_members(tf, root)` 改为对**真正要写盘的路径**校验（`normpath` + `realpath`，必须落在 root 内），只接受普通文件；新增 `_extract_release()` 用 `extractfile` 逐项写字节，不再 `tf.extract(raw_name)`，`bin/*` 强制 0755，新建的中间目录一并 chown 给用户；下载临时目录用 `finally: shutil.rmtree` 清理；下载 URL 改用 `urljoin` 拼接。
- **验证**：构造四种恶意包——`./../../PWNED`、`/tmp/PWNED_ABS`、指向 `/etc` 的 symlink 加穿透成员、指向 `/etc/shadow` 的 hardlink——全部被拒绝且未落盘；正常包（bin/lib/share 三项）解压正常，`lsfg-vk-cli` 权限 0755，目录属主已交还。

### 已知问题 / 待办

按优先级排列，均来自同一轮代码审查，尚未修改。

- **P1**（**1.0.3 已修**）`get_launcher` 内部调用 `_write_layer_conf()`：打开面板就重写 `lsfg.toml`，触发层的 inotify 重载，游戏中可能掉帧。读写应分离，只有配置真的变化才写。
- **P1**（**1.0.3 已修**）安装结果日志被丢弃：前端 `install()` 忽略 `install_lsfg` 返回的 `log` / `error`，失败时用户只看到按钮从“安装中…”变回原样，没有原因。
- **P1**（**1.0.3 已修**）UI 版本靠二进制里的字符串字面量猜（`Running lsfg-vk-ui version\0`），匹配失败时静默回退成层版本，面板仍显示 `UI x.y.z ✓`，状态可能失真。
- **P2** `_health()` 把 healthcheck 输出里任何 `- ` 开头的行当作残留文件路径，输出格式一变就误报。
- **P2** `_conf_summary()` 读的是 `~/.config/lsfg-vk/conf.toml`，与插件实际使用的 `lsfg.toml` 不是同一份，且前端不展示，属死代码 + 误导。
- **P2** runner 无条件 `export MANGOHUD=1`：只要接管游戏就强制加载 MangoHud 层（`no_display=1` 只隐藏不卸载），应跟 HUD 开关或独立配置挂钩。
- **P2** HUD 只有一份全局配置，但按钮渲染在“当前游戏”区块里，看起来像每游戏开关。
- **P2** 锁帧上下限不一致：前端滑块 `max=120`，后端夹到 240；且 `DXVK_FRAME_RATE` 只对 DXVK/VKD3D 生效，锁的是基础帧不是插帧后输出帧，UI 文案未说明。
- **P2** `HudSection` 的 `RegisterForAppDetails` 从不 `unregister`；拿不到启动项状态时按钮一直灰着且无提示。
- **P3** `DEFAULT_CFG` 是 `enabled=True, multiplier=1`：新接管的游戏默认“层加载但不插帧”，容易误以为插帧失效。
- **P3** `USER_HOME` 兜底写死 `/home/rog`，拿不到 `DECKY_USER_HOME` 时会指到开发机路径。
- **P3** `open_ui()` 用 `basename(USER_HOME)` 当用户名、硬编码 `DISPLAY=:0`，Wayland 下起不来；且前端没有调用入口，是死代码。
- **P3** `_norm_entry()` 遇到非数字脏值会抛异常，导致整份 `games.json` 读不出来、面板全挂。
- **P3** 日志前缀仍是 `[lsfg-manager]`，与插件名不一致，排障时容易误判。
- **P3** 仓库没有 CI / release / 卸载入口 / 版本回滚；`dist/` 不入库，`install.sh` 开箱即失败，必须先 `pnpm run build`。

## [1.0.0] - 2026-12-23

首个可用版本。

- 依赖体检：小黄鸭（Lossless Scaling）、lsfg-vk 层、lsfg-vk UI 三项状态与版本
- 一键安装 / 修复：从 `builds.lsfg-vk.dev` 安装层 + CLI + UI
- 启动项只放一个令牌 `~/.local/bin/lsfg-run %command%`，参数全在面板
- 每游戏配置 + `default` 兜底，可脱离默认、可删除回退
- 倍率（x1–x5）/ Flow 通过插件生成的 `lsfg.toml` profile 热切换；x1 = 层加载但不插帧
- 锁帧走 `DXVK_FRAME_RATE` / `VKD3D_FRAME_RATE`
- MangoHud HUD 手动拉起 / 收起，靠配置文件热载
