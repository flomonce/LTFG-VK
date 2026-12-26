# LTFG-VK 路线图与改进方向

> 1.0.7 之后（2026-12-26）开发暂停。本文记录实测结论、已确认缺陷与后续改进方向，下次接手直接从第 1 节开始，不必重复排查。

## 0. 结论速览

1.0.7 的插件壳本身是能工作的：QAM 面板 → 写 `games.json` → 生成 `~/.local/bin/lsfg-run` 启动器 → Steam 启动项 `lsfg-run %command%` → 按 `SteamAppId` 注入 `LSFGVK_PROFILE` 等环境变量。Steam 的 `console_log.txt` 证实 `lsfg-run` 被真实拉起过（12-23 共 15 次、12-24 共 6 次、12-26 共 2 次）。

真正的问题在**生成的 profile 不完整**：合成帧没有被铺到屏幕上，所以「HUD 显示 120FPS」和「画面不顺、无鬼影」可以同时成立。

---

## 1. P0：profile 缺 `pacing_mode` / `override_present_mode`

**现象**：HUD 显示 120FPS（锁 40 帧的游戏），frametime 最小值 0ms，但人物动作不流畅、看不到 3.1 时代那种插帧鬼影。

**根因**：`main.py` 的 `_layer_profile()` 只写了四个字段——`[[profile]]`、`active_in`、`name`、`flow_scale`、`multiplier`。漏了 `pacing_mode` 与 `override_present_mode`。层因此不会改 present mode，也不会按 vsync 把不同合成帧铺到不同刷新周期，多个合成帧挤在同一个 vblank 被 compositor 合并丢弃。present 次数照记 → 帧率数字虚高。

**修复**（已用 `lsfg-vk-cli validate` 验证合法）：

```toml
[[profile]]
name = "dark4"
active_in = ["2344520"]
model = "lsfg-4.0"
multiplier = 2
flow_scale = 0.5
override_present_mode = true
pacing_mode = "vsync"
```

要点：

- `model` 必须显式写。不写时层的默认行为是「有 4.0 shader 就用 4.0，否则静默退回 3.1」，出问题极难定位。
- `pacing_mode` 与 `override_present_mode` 是插帧能否真正上屏的关键开关，不是可选美化项。

---

## 2. P1：4.0 依赖 Lossless Scaling 的 `lsfg-vk` 测试分支，且与 MAKO 互斥

| 事项 | 实测事实 |
| --- | --- |
| 层加载的对象 | 只 `dlopen` 名为 **`lsfg-vk.dll`** 的文件（错误串：`Unable to locate lsfg-vk.dll. Please check your configuration.`），不认 `Lossless.dll` |
| `lsfg-vk.dll` 从哪来 | 仅存在于 Lossless Scaling 的 **lsfg-vk 测试分支**（独立 depot），是作者为外部加载器封的稳定接口 |
| 层支持 4.0 吗 | 支持。2.1.0 二进制内含 `lsfg-4.0`、`LSFG 4.0`、`lsfg4.0-alpha0..5`、`lsfg4.0-beta0..3`、`lsfg4.0-delta0/1/2` 全套 shader |
| 默认分支下会怎样 | 找不到 `lsfg-vk.dll` → 层初始化失败；即使初始化，4.0 shader 也就在默认分支的 `Lossless.dll` 里，我们取不到 |
| 为什么和 MAKO 冲突 | MAKO 自带 `VK_LAYER_MAKO_render`，`mako-run` 里无条件 `export DISABLE_LSFG=1 / DISABLE_LSFGVK=1 / DISABLE_GAMESCOPE_WSI=1`；留在 lsfg-vk 分支 → MAKO 的 4.0 失效，切回默认分支 → 我们的层无法初始化 |

**改进方向**

1. 启动前探测 `Lossless Scaling/lsfg-vk.dll` 是否存在；不存在时面板直接显示「当前 Lossless Scaling 分支不支持 lsfg-vk 加载器，请切到 lsfg-vk 测试分支」，而不是让层静默失败。
2. 检测到 MAKO 插件在场时提示两者互斥，避免用户以为是插件坏了。
3. 记录当时的 `appmanifest_993090.acf` 的 `buildid` / 有无 `betakey` 快照，便于事后归因。

---

## 3. P2：配置模型（用户已明确的期望，必须照做）

- **任意时刻都能看到并编辑全部配置**：游戏不运行时切别的游戏配置、改参数、删配置都要能用；不能只枚举当前运行游戏的配置。
- **运行时只按命中的 AppID 生效**：面板里选中别的配置只是「加载给面板看」，不改变正在跑的实例。
- 曾经出现过「运行中选 B 又弹回 A」的 bug，正确做法是把状态拆成两个：`activeAppId`（启动时命中，决定注入）与 `selectedId`（面板当前显示，决定编辑/删除）。所有写操作只作用于 `selectedId`。
- 下拉菜单**只显示游戏名**，不要拼 `·xN·锁N`。
- 删除只删当前选中项，`default` 不可删；保留单个删除按钮，**不要**每个配置挂一个 ✕。
- `x1` 的语义 = 层加载但不插帧（`multiplier = 1`，已实测 vkcube 下 144FPS/6.9ms 正常渲染）。

---

## 4. P2：手柄可达性

Steam QAM 里的控件必须能被手柄 A 键聚焦、D-pad 移动。原生 `<button>` 直接可用；自绘的 `div`/`span` 点击区不可聚焦——插帧倍数控件就踩过这个坑（手柄选不中）。统一到原生按钮或显式的 `tabIndex` + `onFocus`/`onBlur` 实现。

---

## 5. P3：发布与卸载工程化

- **打包**：zip 顶层必须是一层同名文件夹 `LTFG-VK/`，内含 `plugin.json` 与 `dist/`，不能把文件摊在根目录（Decky 的安装器只认这种结构）。打包脚本加自检：`unzip -l` 的路径深度只允许一层根目录。
- **卸载要能彻底干净**。lsfg-vk 官方安装器的做法是写一份 `~/.local/share/lsfg-vk-installed-files.txt` 清单，卸载按清单删；建议照抄。需要清理的至少包括：
  - `~/.local/lib/liblsfg-vk-layer.so` 与 `.x86.so`
  - `~/.local/share/vulkan/implicit_layer.d/VkLayer_LSFGVK_frame_generation.json` 与 `.x86.json`（少了这两份 json，层才真的不会被任何游戏加载）
  - `~/.local/bin/{lsfg-vk-cli,lsfg-vk-ui,lsfg-run}`、图标、`*.desktop`
  - `~/.config/lsfg-vk/`（含 `conf.toml` 与历史 bak）
  - 插件自己的 `homebrew/settings/LTFG-VK`、`homebrew/data/LTFG-VK`、`homebrew/logs/LTFG-VK`
- **卸载后复查**：`~/.local/share/Steam/steamapps/common/SteamLinuxRuntime_*/var/tmp-*/.../vulkan_imp_layer/` 下会被 pressure-vessel 复制层副本；另外历史装过的 `decky-lsfg-vk` 之类旧插件目录也要一并清。
- **Release**：GitHub 连接器没有 create_release / create_tag 能力，Release 与 tag 只能网页操作；release notes 可从 `CHANGELOG.md` 抽取。

---

## 6. 验证方法论（别再用 HUD 帧率当证据）

1. **启动器是否真的执行** → 只认 `~/.local/share/Steam/logs/console_log.txt` 里的 `Game process added` 命令行；`localconfig.vdf` 只是当前快照，会把历史擦掉，不能当「从没跑过」的证据。
2. **层是否加载** → `LSFGVK_LOG_LEVEL=debug LSFGVK_LOG_FILE=/tmp/vk.log`。
3. **合成帧是否上屏** → 看 frametime 分布与 pacing 行为，对比开关 `pacing_mode` 前后的画面流畅度。HUD 的 FPS 记的是 present 次数，会被 compositor 合并欺骗：120FPS + min 0ms 完全可能是 40fps 的真实节奏。
4. **优先级** → profile 文件值覆盖环境变量（实测 env=5 + profile=2 → 实际 2）。倍率/Flow/模型只能走文件。
5. **热更新** → 层有 inotify `ConfigWatcher`，改 `conf.toml` / `lsfg.toml` 立即 reload；但 present mode 变更是否热生效未验证。

---

## 7. 仍待验证的开放问题

- [ ] `pacing_mode = "vsync"` + `override_present_mode = true` 在 gamescope 下能否真的把 40fps 铺成 80fps 上屏（核心待验证项，也是 1.0.7 之后唯一没跑通的环节）。
- [ ] present mode 从 mailbox 改 vsync 是否需要重启游戏才生效。
- [ ] Lossless Scaling 切到 lsfg-vk 分支后，Steam 是否会再次自动更新回默认分支（12-26 曾观察到 14:34 的一次自动更新把分支切回默认）。
- [ ] 3x / 4x 高位倍率在 vsync 节奏下的延迟代价，是否值得提供「锁帧上限」联动选项。
- [ ] 是否提供一个模型选择（auto / 3.1 / 4.0）让用户显式控制，而不是依赖「有 4.0 就用 4.0」。

---

## 8. 速查事实表

**profile 合法键**：`allow_fp16`、`color_space`、`flow_scale`、`model`、`multiplier`、`override_present_mode`、`pacing_mode`、`performance_mode`、`preserve_swapchain_image_count`、`transfer_function`

**层环境变量**：`DISABLE_LSFGVK`、`LSFGVK_CONFIG`、`LSFGVK_PROFILE`、`LSFGVK_MULTIPLIER`、`LSFGVK_FLOW_SCALE`、`LSFGVK_MODEL`、`LSFGVK_DLL_PATH`、`LSFGVK_LOG_FILE`、`LSFGVK_LOG_LEVEL`、`LSFGVK_PACING_MODE`、`LSFGVK_OVERRIDE_PRESENT_MODE`

**层 JSON**：`disable_environment: {"DISABLE_LSFGVK": "1"}`、`library_path: "../../../lib/liblsfg-vk-layer.so"`、`type: GLOBAL`

**层版本**：`liblsfg-vk-layer.so` 2.1.0（2026-12-21 发布，正是为 4.0 发的版本）

**校验命令**：`lsfg-vk-cli validate -c <path.toml> -p`，通过时回读应出现 `Model` / `Pacing mode` / `Override present mode` 三行
