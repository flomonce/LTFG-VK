# LTFG-VK

**Lightweight Technology Frame Generation for Vulkan** — 一个 Decky Loader 插件，把 [lsfg-vk](https://github.com/PancakeTAS/lsfg-vk) 的插帧能力做成 SteamOS / Bazzite 上的「按游戏配置 + 运行中热切换」面板。

> LTFG-VK 是本项目的名字，不是又一套插帧实现：真正干活的仍然是 `lsfg-vk` 层和 Lossless Scaling 的 `lsfg` 动态库，本插件负责检测、安装、注入和按游戏管理配置。

## 功能

- **依赖体检**：一条命令看清「小黄鸭 / lsfg-vk 层 / lsfg-vk UI」三项是否就位、版本各是多少
- **一键安装 / 修复**：直接从官方构建站 `builds.lsfg-vk.dev` 安装层 + CLI + UI
- **启动项只放一个令牌**：给游戏加一次 `~/.local/bin/lsfg-run %command%`，之后所有参数都在面板里改，不再碰启动项
- **按游戏配置 + 默认兜底**：`default` 管所有没单独配置的游戏，单个游戏可「保存独立配置」脱离默认，随时删除回退
- **运行中热切换倍率 / Flow**：改完立即生效（靠层自己的 inotify 配置热载），不用重开游戏
- **x1 = 加载层但不插帧**：层照常注入、`multiplier = 1` 不生成新帧，方便对比与排障
- **锁帧**：按游戏设置 `DXVK_FRAME_RATE` / `VKD3D_FRAME_RATE`

## 环境要求

| 项目 | 说明 |
|---|---|
| 系统 | SteamOS / Bazzite 等带 Decky Loader 的 Linux 游戏系统（桌面模式或 Gaming Mode 都能用） |
| Decky Loader | 已安装并可正常加载第三方插件 |
| Lossless Scaling | 需要其 `lsfg` 动态库（Steam 上的 Lossless Scaling，appid `993090`），插件会检测 |
| 权限 | 安装层与改插件目录需要 root，本插件的 `plugin.json` 带 `flags: ["root"]` |

## 安装

### 方式一：手动构建

```bash
git clone https://github.com/flomonce/LTFG-VK.git
cd LTFG-VK
pnpm install
pnpm run build          # 产出 dist/index.js

sudo mkdir -p ~/homebrew/plugins/LTFG-VK
sudo cp -a plugin.json package.json main.py dist ~/homebrew/plugins/LTFG-VK/
sudo systemctl restart plugin_loader
```

### 方式二：仓库内脚本

```bash
sudo ./install.sh       # 默认装到 ~/homebrew/plugins/LTFG-VK 并重启 plugin_loader
```

装好后打开 QAM → Decky → **LTFG-VK**。

## 游戏启动项（关键）

插件不会自己去改游戏配置。每游戏参数的注入完全靠游戏启动项里的这一个令牌：

```text
/home/<用户名>/.local/bin/lsfg-run %command%
```

面板顶部的「添加启动项到本游戏」就是在替你写这一行（写成功后会变成「已接管启动项 · 点此还原」）。如果那个按钮没反应或没生效，手动加一次完全等价：

1. 先在 QAM 里打开一次 LTFG-VK 面板（确保 `~/.local/bin/lsfg-run` 已生成）
2. Steam → 库 → 右键该游戏 → 属性 → 通用 → 启动选项
3. 填入 `/home/<用户名>/.local/bin/lsfg-run %command%`（`<用户名>` 换成自己的，`%command%` 必须留在最后）
4. 存好之后把游戏完全退出再进，启动项才会被重新读

几个容易弄错的地方：

- **只能有一份**：重复添加会出现两个令牌，插件认不出来，表现为参数怎么改都不生效。
- **非 Steam 快捷方式同样适用**：令牌写在「属性 → 快捷方式 → 启动选项」里。
- **不要加引号**，路径里也不能有空格（用户名带空格的话这条暂时用不了）。
- **想停用某个游戏**：把启动项里这串删掉就行，插件对该游戏不再做任何事。
- **没接管的游戏插件完全不插手**，不会有任何环境变量被注入。

> 这一块目前只写在文档里：按钮走的是 Steam 客户端的内部接口，Steam 一改就可能失效，到时不必等插件更新，按上面步骤手动加即可。

## 使用

1. **依赖**：先看面板最下方三项是否都是 ✓。缺 `lsfg-vk` 就点「安装 / 修复 lsfg-vk」。
2. **接管本游戏**：启动想插帧的游戏，QAM 面板顶部点「添加启动项到本游戏」。这一步只把 `~/.local/bin/lsfg-run %command%` 写进该游戏的启动项；没接管的游戏插件完全不插手。（按钮不生效就用上面「游戏启动项」里的手动方法）
3. **调参数**：
   - `插帧` 开关：关掉等于 `DISABLE_LSFGVK=1`，层根本不挂
   - `倍率` x1–x5：x1 是「层在、不插帧」；x2 以上按倍率生成
   - `Flow`：插帧的 flow scale，越低越快、越高越稳
   - `锁帧`：0 为不限
4. **配置管理**：「配置」下拉列出 `默认` 与所有已保存的游戏配置，选谁就编辑谁（选别的游戏只改配置、不影响当前运行）。当前游戏想脱离默认，点「为当前游戏保存配置」；不想留了就点下面的删除按钮（默认项不可删）。

### 生效时机

| 改动 | 是否需要重开游戏 |
|---|---|
| 倍率、Flow | 否，立即热载 |
| 插帧开 / 关 | 是（启动时的环境变量） |
| 锁帧 | 是（`DXVK_FRAME_RATE` 在进程启动时读取） |

## 工作原理

插件生成的启动器 `~/.local/bin/lsfg-run` 在游戏启动时读取 `games.json`：

```
SteamAppId → 命中该游戏的独立配置，没有就用 default
  enabled=false            → export DISABLE_LSFGVK=1
  enabled=true             → export LSFGVK_CONFIG=<插件生成的 lsfg.toml>
                             export LSFGVK_PROFILE=lsfgm-<appid|default>
  lock_fps>0               → export DXVK_FRAME_RATE / VKD3D_FRAME_RATE
exec "$@"
```

几个关键点都是实测出来的：

- 倍率 / Flow **不能**用 `LSFGVK_MULTIPLIER` 之类环境变量做热切换：profile 命中时环境变量会被配置文件里的值覆盖。所以参数写进插件自己生成的 `lsfg.toml` 里的 profile，靠 `LSFGVK_PROFILE` 选中，层用 inotify 监听该文件，改动即重载。
- `multiplier = 1` 是合法的（层只拒绕 `< 1`），效果就是「层加载、不建生成管线」——这才是真正的 x1。
- HUD 不归这个插件管：Steam 的性能叠加层（mangoapp）自己有一套，插件不再注入 `MANGOHUD`，避免屏幕上出现第二套 HUD。试过用 `mangohudctl` 从面板拉起一份备份 HUD，实测对本机运行中的实例无效（命令返回 0 但不生效），所以整块撤掉了。

## 配置文件

全部在插件自己的设置目录里，不污染 `~/.config`：

```
~/homebrew/settings/LTFG-VK/
├── games.json      # {"version":2,"default":{...},"games":{"<appid>":{...}}}
└── lsfg.toml       # 给 lsfg-vk 层用的 profile（插件自动生成）
```

从 0.x（旧名 `LSFGManager`）升级时，插件会自动把老设置目录里的上述文件搬过来。

## 目录结构

```
LTFG-VK/
├── main.py            # 后端：状态检测、安装、配置存储、启动器 / profile 生成
├── src/index.tsx      # 前端：QAM 面板
├── dist/index.js      # 构建产物（不入库，pnpm run build 生成）
├── plugin.json        # Decky 插件元信息
└── install.sh
```

## 已知限制

- 需要游戏能被 Steam 写入启动项；某些反作弊或特殊启动方式下可能不生效（此时按「游戏启动项」手动加）。
- 插帧开关和锁帧依赖进程启动时的环境变量，改了要重进游戏。
- 只在 Bazzite（KDE，Decky Loader v4.0.0）上实测过；其他发行版理论上同样适用，但未逐项验证。

## 致谢

- [lsfg-vk](https://github.com/PancakeTAS/lsfg-vk) — 真正实现 Vulkan 层插帧
- [Lossless Scaling](https://store.steampowered.com/app/993090/) — 提供 `lsfg` 算法库
- MAKO 插件 — 每游戏 profile、单一启动器令牌的整体设计参考

## 许可证

MIT，见 [LICENSE](LICENSE)。
