#!/usr/bin/env python

"""LTFG-VK — Lightweight Technology Frame Generation for Vulkan

Decky 插件后端，负责：
1. 检测插帧链路上各组件的安装状态与版本（小黄鸭 / lsfg-vk 层 / lsfg-vk 面板 UI）
2. 从官方构建站 builds.lsfg-vk.dev 安装/修复 lsfg-vk（层 + CLI + UI 同一个包）
3. 管理每游戏配置（default 兜底）、生成启动器 lsfg-run、按配置写层 profile / MangoHud 配置
"""

import asyncio
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
import urllib.request
from urllib.parse import urljoin

import decky  # type: ignore

BUILD_INDEX = "https://builds.lsfg-vk.dev/"
LOSSLESS_APPID = "993090"

# 本插件依赖的最低 lsfg-vk 版本（层 / CLI / UI 同包同版本）。
# 2.1.0 是本机实测可用、且我们生成的 profile 格式（version = 2 + [[profile]]）所依赖的版本；
# 低于它的安装一律中止、绝不降级，装完发现低于它则回滚到原版本。
MIN_LSFG_VERSION = "2.1.0"

USER_HOME = getattr(decky, "DECKY_USER_HOME", None) or "/home/rog"
LOCAL_PREFIX = os.path.join(USER_HOME, ".local")
BIN_DIR = os.path.join(LOCAL_PREFIX, "bin")
LIB_DIR = os.path.join(LOCAL_PREFIX, "lib")
LAYER_DIR = os.path.join(LOCAL_PREFIX, "share", "vulkan", "implicit_layer.d")
CLI = os.path.join(BIN_DIR, "lsfg-vk-cli")
UI = os.path.join(BIN_DIR, "lsfg-vk-ui")
LAYER_SO = os.path.join(LIB_DIR, "liblsfg-vk-layer.so")
LAYER_JSON = os.path.join(LAYER_DIR, "VkLayer_LSFGVK_frame_generation.json")
CONF = os.path.join(USER_HOME, ".config", "lsfg-vk", "conf.toml")

# 每游戏配置 + 启动器（照 MAKO 的模型：启动项里只放一个我们自己的包装器，参数不进启动项）
# 每游戏配置放在插件自己的设置目录里（Decky 分给本插件的 settings），不散落在 ~/.config
MGR_DIR = getattr(decky, "DECKY_PLUGIN_SETTINGS_DIR", None) or os.path.join(
    USER_HOME, "homebrew", "settings", "LTFG-VK"
)
# 0.x 时插件叫 LSFGManager，改名为 LTFG-VK 后把老设置目录整体搬过来
LEGACY_SETTINGS_DIR = os.path.join(USER_HOME, "homebrew", "settings", "LSFGManager")
GAMES_JSON = os.path.join(MGR_DIR, "games.json")
# HUD 用 MangoHud 自己的配置文件，改文件即可热切换显示/隐藏（实测无需重启游戏）
HUD_CONF = os.path.join(MGR_DIR, "mangohud.conf")
# 层自己监听这个文件（inotify），改倍率/Flow 运行中立即生效；不碰用户的 ~/.config/lsfg-vk/conf.toml
LAYER_CONF = os.path.join(MGR_DIR, "lsfg.toml")
PROFILE_PREFIX = "lsfgm-"
PROFILE_NEVER = "__lsfgm_inactive__"
LEGACY_GAMES_JSON = os.path.join(USER_HOME, ".config", "lsfg-manager", "games.json")
RUNNER = os.path.join(BIN_DIR, "lsfg-run")

RUNNER_SH = r'''#!/bin/sh
# LTFG-VK 启动器：按 SteamAppId 读插件设置里的 games.json，
# 游戏有自己的配置就用它，没有就走 default；然后注入 lsfg-vk / 锁帧 / HUD 环境变量。
# 启动项里只留这个文件本身，参数全在插件里。
cfg="__LSFG_GAMES_JSON__"
hudconf="__LSFG_HUD_CONF__"
layerconf="__LSFG_LAYER_CONF__"
appid="${SteamAppId:-${SteamGameId:-}}"
if [ -f "$cfg" ]; then
  py=/usr/bin/python3
  [ -x "$py" ] || py=python3
  if command -v "$py" >/dev/null 2>&1; then
    eval "$("$py" - "$cfg" "$appid" "$hudconf" "$layerconf" <<'PY'
import json, sys
cfgp, appid, hudconf, layerconf = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
try:
    data = json.load(open(cfgp))
except Exception:
    data = {}
if isinstance(data, dict) and ("games" in data or "default" in data):
    default = data.get("default") or {}
    games = data.get("games") or {}
else:
    default = {}
    games = data if isinstance(data, dict) else {}
g = games.get(str(appid))
if not isinstance(g, dict) or not g:
    g = default
if not isinstance(g, dict) or not g:
    sys.exit(0)
# HUD：MangoHud 先加载、默认隐藏，面板按钮改配置文件随时拉起，不用重启游戏
print("export MANGOHUD=1")
print('export MANGOHUD_CONFIGFILE="%s"' % hudconf)
mult = int(g.get("multiplier") or 1)
fps = int(g.get("lock_fps") or 0)
# 倍率/Flow 通过插件自己的 profile 传（层会热载这个文件，运行中能改）
# x1 = 层照常加载、只是 multiplier=1 不插帧（与 MAKO 的 x1 一致）；关掉插帧才彻底不加载
if g.get("enabled"):
    print("export LSFGVK_CONFIG=\"%s\"" % layerconf)
    key = str(appid) if str(appid) in games and games.get(str(appid)) else "default"
    print("export LSFGVK_PROFILE=\"lsfgm-%s\"" % key)
else:
    print("export DISABLE_LSFGVK=1")
if g.get("enabled") and fps > 0:
    print("export DXVK_FRAME_RATE=%d" % fps)
    print("export VKD3D_FRAME_RATE=%d" % fps)
PY
)"
  fi
fi
exec "$@"
'''


logger = decky.logger

_cache = {"t": 0.0, "health": None}
# UI 版本也缓存：读一次二进制要 16MB，按 (mtime, size) 失效
_ui_cache = {"key": None, "version": None}


def _ver_tuple(v):
    """'2.1.0' / 'v2.1' / '2.1.0-1' → (2, 1, 0)，解析不出返回 None"""
    if not isinstance(v, str):
        return None
    m = re.match(r"^[vV]?(\d+(?:\.\d+)*)", v.strip())
    if not m:
        return None
    parts = [int(x) for x in m.group(1).split(".")]
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts[:3])


def _below_min(version):
    """version 是否低于 MIN_LSFG_VERSION；版本未知（None）不算低，交给后续校验"""
    a, b = _ver_tuple(version), _ver_tuple(MIN_LSFG_VERSION)
    return bool(a and b and a < b)


def _run(cmd, timeout=20, env=None):
    try:
        p = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )
        return p.returncode, (p.stdout or "") + (p.stderr or "")
    except subprocess.TimeoutExpired as e:
        out = ""
        for s in (e.stdout, e.stderr):
            if s:
                out += s if isinstance(s, str) else s.decode("utf-8", "replace")
        return -1, out
    except FileNotFoundError:
        return -2, "not found"


def _steam_root():
    for p in (
        os.path.join(USER_HOME, ".local", "share", "Steam"),
        os.path.join(USER_HOME, ".steam", "steam"),
        os.path.join(USER_HOME, ".steam", "root"),
    ):
        if os.path.isdir(os.path.join(p, "steamapps")):
            return p
    return None


def _health():
    """跑一次官方 healthcheck，缓存 60 秒，拿到权威版本号"""
    now = time.time()
    if _cache["health"] and now - _cache["t"] < 60:
        return _cache["health"]
    info = {
        "ok": False,
        "cli_version": None,
        "layer_version": None,
        "issues": [],
        "hints": [],
        "raw": "",
    }
    if os.path.exists(CLI):
        rc, out = _run([CLI, "healthcheck"], timeout=25)
        info["raw"] = out
        m = re.search(r"lsfg-vk-cli version:\s*([0-9][\w.\-+]*)", out)
        if m:
            info["cli_version"] = m.group(1)
        m = re.search(r"lsfg-vk-layer version:\s*([0-9][\w.\-+]*)", out)
        if m:
            info["layer_version"] = m.group(1)
        info["ok"] = bool(info["cli_version"] or info["layer_version"])
        for line in out.splitlines():
            s = line.strip()
            if not s.startswith("- "):
                continue
            path = s[2:]
            if path.endswith(".desktop"):
                info["hints"].append("旧安装残留桌面项：%s（可删）" % path)
            elif os.path.exists(path):
                info["hints"].append("旧安装残留文件：%s" % path)
        if info["cli_version"] and info["layer_version"] and info["cli_version"] != info["layer_version"]:
            info["issues"].append(
                "CLI 与层版本不一致（%s / %s）" % (info["cli_version"], info["layer_version"])
            )
    _cache["health"] = info
    _cache["t"] = now
    return info


def _ui_version():
    """UI 版本探测，返回 {'version': str|None, 'source': 'binary'|'inferred'|None}。

    UI 没有 --version 子命令。以前是离屏起一个 Qt 进程抓首行 'Running lsfg-vk-ui
    version x.y.z'，实测要挂住好几秒（Qt 起不来就等到超时），面板打开时就卡在这里。
    现在直接读二进制里紧跟在那个字符串后面的版本字面量，毫秒级。读一次 16MB，所以
    结果按 (mtime, size) 缓存，别每次开面板都重读。

    匹配不到时不再把层版本当 UI 版本静默返回（那会让面板显示一个"确认过"的假版本），
    而是标成 source='inferred'，前端据此显示「（推断）」。
    """
    empty = {"version": None, "source": None}
    if not os.path.exists(UI):
        return dict(empty)
    try:
        st = os.stat(UI)
    except OSError:
        return dict(empty)
    key = (st.st_mtime_ns, st.st_size)
    if _ui_cache["key"] == key and _ui_cache["version"]:
        return dict(_ui_cache["version"])
    info = dict(empty)
    try:
        with open(UI, "rb") as f:
            blob = f.read(16 * 1024 * 1024)
        # 实测排布是 'Running lsfg-vk-ui version \x002.1.0\x00'：中间可能夹空格/对齐补的 NUL
        m = re.search(
            rb"Running lsfg-vk-ui version[\s\x00]*([0-9][0-9A-Za-z.\-+]*)", blob
        )
        if m:
            info = {"version": m.group(1).decode("utf-8", "replace"), "source": "binary"}
    except Exception as e:
        logger.warning("read ui version from binary failed: %s" % e)
    if info["version"] is None:
        # 退路：UI 与层同包发布，版本应当一致——但这是推断，不是读到的
        layer_ver = _health().get("layer_version")
        if layer_ver:
            info = {"version": layer_ver, "source": "inferred"}
    _ui_cache["key"] = key
    _ui_cache["version"] = dict(info)
    return info


def _lossless_status():
    root = _steam_root()
    res = {"found": False, "version": None, "path": None, "detail": [], "requires_purchase": True}
    if not root:
        res["detail"].append("没找到 Steam 库")
        return res
    common = os.path.join(root, "steamapps", "common", "Lossless Scaling")
    acf = os.path.join(root, "steamapps", "appmanifest_%s.acf" % LOSSLESS_APPID)
    res["path"] = common
    if not os.path.isdir(common):
        res["detail"].append("未安装（这个是付费应用，没装就跳过）")
        return res

    res["found"] = True
    dll = os.path.join(common, "Lossless.dll")
    vkdll = os.path.join(common, "lsfg-vk.dll")
    has_lossless = os.path.exists(dll)
    has_vk = os.path.exists(vkdll)
    res["detail"].append("Lossless.dll %s" % ("已就位" if has_lossless else "缺失"))
    res["detail"].append(
        "lsfg-vk.dll %s（%s）"
        % ("已就位" if has_vk else "缺失", "vk 分支" if has_vk else "不是 vk 分支")
    )

    if os.path.exists(acf):
        try:
            with open(acf, "r", encoding="utf-8", errors="replace") as f:
                txt = f.read()
            m = re.search(r'"buildid"\s*"(\d+)"', txt)
            mu = re.search(r'"LastUpdated"\s*"(\d+)"', txt)
            if m:
                res["version"] = "Steam build " + m.group(1)
            if mu:
                res["detail"].append(
                    "Steam 更新时间 %s" % time.strftime("%Y-%m-%d %H:%M", time.localtime(int(mu.group(1))))
                )
        except Exception as e:
            logger.warning("read acf failed: %s" % e)

    if res["version"] is None:
        mt = os.path.getmtime(vkdll if has_vk else common)
        res["version"] = "文件 %s" % time.strftime("%Y-%m-%d", time.localtime(mt))
    return res


def _layer_status():
    health = _health()
    files = {
        "liblsfg-vk-layer.so": os.path.exists(LAYER_SO),
        "VkLayer_LSFGVK_frame_generation.json": os.path.exists(LAYER_JSON),
        "lsfg-vk-cli": os.path.exists(CLI),
    }
    found = all(files.values())
    detail = ["%s %s" % (k, "✓" if v else "✗") for k, v in files.items()]
    return {
        "found": found,
        "version": health.get("layer_version"),
        "cli_version": health.get("cli_version"),
        "detail": detail,
        "issues": health.get("issues", []),
        "min_version": MIN_LSFG_VERSION,
        "outdated": _below_min(health.get("layer_version")),
    }


def _ui_status():
    present = os.path.exists(UI)
    info = _ui_version() if present else {"version": None, "source": None}
    ver = info.get("version")
    src = info.get("source")
    if not present:
        detail = ["lsfg-vk-ui 缺失"]
    elif src == "binary":
        detail = ["lsfg-vk-ui 已就位，版本 %s（读自二进制）" % ver]
    elif src == "inferred":
        detail = [
            "lsfg-vk-ui 已就位；版本 %s 是按「与层同包发布」推出来的，没从二进制读到" % ver
        ]
    else:
        detail = ["lsfg-vk-ui 已就位，版本未知"]
    return {
        "found": present,
        "version": ver,
        "version_source": src,
        "path": UI,
        "detail": detail,
    }


def _conf_summary():
    if not os.path.exists(CONF):
        return {"found": False, "profiles": 0, "names": []}
    try:
        try:
            import tomllib

            with open(CONF, "rb") as f:
                data = tomllib.load(f)
            profs = data.get("profile") or data.get("profiles") or []
            names = [str(p.get("name") or "未命名") for p in profs]
            if names:
                return {"found": True, "profiles": len(names), "names": names[:12]}
        except Exception:
            pass
        with open(CONF, "r", encoding="utf-8", errors="replace") as f:
            txt = f.read()
        names = [
            bytes(n, "utf-8").decode("unicode_escape") if "\\u" in n else n
            for n in re.findall(r'^\s*name\s*=\s*"([^"]*)"', txt, re.M)
        ]
        return {"found": True, "profiles": len(names), "names": names[:12]}
    except Exception:
        return {"found": False, "profiles": 0, "names": []}


def _latest_release():
    req = urllib.request.Request(BUILD_INDEX, headers={"User-Agent": "lsfg-manager/0.1"})
    with urllib.request.urlopen(req, timeout=20) as r:
        html = r.read().decode("utf-8", "replace")
    m = re.search(r'href="([^"]+\.tar\.xz)"[^>]*>[^<]*Latest release \(([^)"]+)\)', html)
    if not m:
        m = re.search(r'href="(lsfg-vk-[0-9][^"]*\.tar\.xz)"[^>]*>', html)
        if not m:
            raise RuntimeError("没在构建站索引里找到 release 包")
        return {"file": m.group(1), "version": None}
    return {"file": m.group(1), "version": m.group(2)}


def _safe_members(tf, root):
    """逐个校验 tar 成员：只接受普通文件，且解析后的落点必须在 root 之内。

    校验用的就是后面真正写盘的那个路径（不再先 lstrip 成另一个名字），
    并且直接拒绝符号链接 / 硬链接 / 设备节点——否则先放一个指向 /etc 的链接、
    再用后面的成员穿过它写，就能越界。
    """
    root = os.path.realpath(root)
    for m in tf.getmembers():
        raw = m.name or ""
        if not raw or raw in (".", "./"):
            continue
        if m.isdir():
            continue
        if raw.startswith("/") or os.path.isabs(raw):
            raise RuntimeError("包里有绝对路径: %s" % raw)
        norm = os.path.normpath(raw)
        if norm == ".." or norm.startswith(".." + os.sep):
            raise RuntimeError("包里有越界路径: %s" % raw)
        if not m.isfile():
            raise RuntimeError("包里有非普通文件（链接/设备/FIFO）: %s" % raw)
        target = os.path.realpath(os.path.join(root, norm))
        if target != root and not target.startswith(root + os.sep):
            raise RuntimeError("包里有越界路径: %s" % raw)
        yield m, norm, target


def _extract_release(tar_path, root, uid, gid):
    """把 release 包安全解到 root：只写普通文件、逐项校验、新建的目录也交还给用户"""
    os.makedirs(root, exist_ok=True)
    written = []
    made_dirs = []
    with tarfile.open(tar_path, "r:xz") as tf:
        for m, rel, target in _safe_members(tf, root):
            parent = os.path.dirname(target)
            missing = []
            while parent and parent != root and not os.path.isdir(parent):
                missing.append(parent)
                parent = os.path.dirname(parent)
            for p in reversed(missing):
                os.mkdir(p)
                made_dirs.append(p)

            src = tf.extractfile(m)
            if src is None:
                continue
            with src, open(target, "wb") as out:
                shutil.copyfileobj(src, out)
            mode = 0o755 if rel.startswith("bin/") else ((m.mode & 0o777) or 0o644)
            try:
                os.chmod(target, mode)
            except OSError:
                pass
            try:
                os.chown(target, uid, gid)
            except OSError:
                pass
            written.append(target)
    for p in made_dirs:
        try:
            os.chown(p, uid, gid)
        except OSError:
            pass
    return written


def _chown_user(path):
    try:
        st = os.stat(USER_HOME)
        os.chown(path, st.st_uid, st.st_gid)
    except Exception:
        pass


def _runner_body():
    return (
        RUNNER_SH.replace("__LSFG_GAMES_JSON__", GAMES_JSON)
        .replace("__LSFG_HUD_CONF__", HUD_CONF)
        .replace("__LSFG_LAYER_CONF__", LAYER_CONF)
    )


def _ensure_runner():
    """把启动器脚本写到 ~/.local/bin/lsfg-run（内容变了才重写），返回其路径"""
    os.makedirs(BIN_DIR, exist_ok=True)
    need = True
    if os.path.exists(RUNNER):
        try:
            with open(RUNNER, "r", encoding="utf-8") as f:
                need = f.read() != _runner_body()
        except Exception:
            need = True
    body = _runner_body()
    if need:
        with open(RUNNER, "w", encoding="utf-8") as f:
            f.write(body)
    os.chmod(RUNNER, 0o755)
    _chown_user(RUNNER)
    return RUNNER


DEFAULT_CFG = {"enabled": True, "multiplier": 1, "flow": 0.8, "lock_fps": 0}


def _migrate_legacy_settings():
    """把 0.x（LSFGManager）的设置目录内容搬到 1.0（LTFG-VK），只补缺失文件"""
    if os.path.abspath(MGR_DIR) == os.path.abspath(LEGACY_SETTINGS_DIR):
        return
    if not os.path.isdir(LEGACY_SETTINGS_DIR):
        return
    try:
        os.makedirs(MGR_DIR, exist_ok=True)
        for name in ("games.json", "mangohud.conf", "lsfg.toml"):
            src = os.path.join(LEGACY_SETTINGS_DIR, name)
            dst = os.path.join(MGR_DIR, name)
            if os.path.exists(src) and not os.path.exists(dst):
                with open(src, "rb") as a, open(dst, "wb") as b:
                    b.write(a.read())
                _chown_user(dst)
        _chown_user(MGR_DIR)
    except Exception:
        pass


def _load_raw():
    _migrate_legacy_settings()
    if not os.path.exists(GAMES_JSON) and os.path.exists(LEGACY_GAMES_JSON):
        try:
            os.makedirs(MGR_DIR, exist_ok=True)
            with open(LEGACY_GAMES_JSON, "r", encoding="utf-8") as src, open(
                GAMES_JSON, "w", encoding="utf-8"
            ) as dst:
                dst.write(src.read())
            _chown_user(GAMES_JSON)
            _chown_user(MGR_DIR)
        except Exception:
            pass
    try:
        with open(GAMES_JSON, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_json(path, data):
    os.makedirs(MGR_DIR, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2, sort_keys=True)
    os.replace(tmp, path)
    _chown_user(path)
    _chown_user(MGR_DIR)


def _norm_entry(raw):
    """一条配置（默认或某游戏）：插帧开关 / 倍率 / flow / 锁基础帧"""
    g = raw if isinstance(raw, dict) else {}
    out = {
        "enabled": bool(g.get("enabled")),
        "multiplier": max(1, min(5, int(g.get("multiplier") or 1))),
        "flow": min(1.0, max(0.25, float(g.get("flow") or 0.8))),
        "lock_fps": max(0, min(240, int(g.get("lock_fps") or 0))),
    }
    name = g.get("name")
    if isinstance(name, str) and name.strip():
        out["name"] = name.strip()[:80]
    return out


def _load_store():
    """{version, default: {...}, games: {appid: {...}}}；老的扁平格式自动迁移"""
    data = _load_raw()
    if isinstance(data, dict) and ("games" in data or "default" in data):
        d = data.get("default")
        games = data.get("games")
    else:
        d, games = None, data
    store = {
        "version": 2,
        "default": _norm_entry(d) if isinstance(d, dict) and d else dict(DEFAULT_CFG),
        "games": {},
    }
    if isinstance(games, dict):
        for k, v in games.items():
            if isinstance(v, dict) and v:
                store["games"][str(k)] = _norm_entry(v)
    return store


def _save_store(store):
    _save_json(GAMES_JSON, store)
    _write_layer_conf()


HUD_CONF_KEYS = [
    "no_display",
    "fps",
    "frametime",
    "gpu_stats",
    "cpu_stats",
    "position=top-left",
    "font_size=24",
]


def _write_hud_conf(visible):
    """MangoHud 会热载这个文件，改 no_display 就能在游戏运行中拉起/收起 HUD"""
    os.makedirs(MGR_DIR, exist_ok=True)
    lines = []
    for k in HUD_CONF_KEYS:
        if k == "no_display":
            lines.append("no_display=%d" % (0 if visible else 1))
        else:
            lines.append(k)
    with open(HUD_CONF, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    _chown_user(HUD_CONF)
    _chown_user(MGR_DIR)
    return HUD_CONF


def _layer_profile(name, cfg):
    mult = max(1, min(5, int(cfg.get("multiplier") or 1)))
    flow = min(1.0, max(0.25, float(cfg.get("flow") or 0.8)))
    return "\n".join(
        [
            "[[profile]]",
            'active_in = [ "%s" ]' % PROFILE_NEVER,
            'name = "%s"' % name,
            "flow_scale = %.2f" % flow,
            "multiplier = %d" % mult,
            "",
        ]
    )


def _layer_conf_text(store):
    blocks = ["version = 2", "", "[global]", 'log_level = "info"', ""]
    blocks.append(_layer_profile(PROFILE_PREFIX + "default", store["default"]))
    for appid, cfg in sorted(store["games"].items()):
        blocks.append(_layer_profile(PROFILE_PREFIX + str(appid), cfg))
    return "\n".join(blocks)


def _write_layer_conf(store=None):
    """把 default + 每游戏配置写成层自己的 profile 文件。

    两层保护：
    1. 内容没变就不写——层用 inotify 盯着这个文件，任何一次无谓重写都会让它 reload
       全部 profile，游戏正在跑的时候正好撞上编译着色器就会掉帧。
    2. store 读不出来时（比如 games.json 里被写进脏值）宁可不动这个文件，也不要用
       默认值把它覆盖掉，否则用户的每游戏配置会被悄悄抹平。
    原地改写（不换 inode），因为层是按路径盯的。"""
    try:
        if store is None:
            store = _load_store()
        text = _layer_conf_text(store)
    except Exception:
        logger.exception("build layer conf failed, keep existing file")
        return LAYER_CONF
    try:
        with open(LAYER_CONF, "r", encoding="utf-8") as f:
            if f.read() == text:
                return LAYER_CONF
    except Exception:
        pass
    os.makedirs(MGR_DIR, exist_ok=True)
    try:
        with open(LAYER_CONF, "w", encoding="utf-8") as f:
            f.write(text)
        _chown_user(LAYER_CONF)
        _chown_user(MGR_DIR)
    except Exception:
        logger.exception("write layer conf failed")
    return LAYER_CONF


def _hud_visible():
    try:
        with open(HUD_CONF, "r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if line.startswith("no_display="):
                    return line.split("=", 1)[1].strip() in ("0", "false", "False")
    except Exception:
        pass
    return False


# 下面这几个是纯同步、可能拖很久的活（子进程 healthcheck 最长 25s、下载最长 120s、
# 读 16MB 二进制、写文件）。Decky 的插件后端是单事件循环，直接在 async 方法里跑会
# 把整个插件卡住（安装期间连"刷新"都点不动），所以统一丢到线程里执行。

def _status_payload():
    health = _health()
    layer = _layer_status()
    hints = list(health.get("hints", []))
    if layer.get("outdated"):
        hints.insert(
            0,
            "lsfg-vk %s 低于插件要求的最低版 %s，请升级后再用（不会自动降级）"
            % (layer.get("version") or "未知", MIN_LSFG_VERSION),
        )
    return {
        "ok": True,
        "lossless": _lossless_status(),
        "layer": layer,
        "ui": _ui_status(),
        "config": _conf_summary(),
        "hints": hints,
        "health_ok": health.get("ok", False),
        "health_raw": (health.get("raw") or "")[-600:],
    }


def _launcher_payload():
    """只保证启动器文件在，并把要写进启动项的令牌返回。

    这里以前无条件调 _write_layer_conf()，于是每开一次 QAM 面板就重写一次 lsfg.toml、
    让层 reload 一遍 profile；而且 _load_store() 一抛异常整个 get_launcher 就失败，
    前端拿到 token=null 会把面板全灰掉。现在：
    - 只在层配置**还不存在**时补一份默认的（内容相同则 _write_layer_conf 自己不写）；
    - 任何一步出错都只记日志，不影响令牌返回。
    """
    try:
        if not os.path.exists(LAYER_CONF):
            _write_layer_conf()
    except Exception:
        logger.exception("ensure layer conf failed (启动器照常可用)")
    path = _ensure_runner()
    return {"ok": True, "path": path, "token": path}


def _backup_files(paths):
    """覆盖前把即将被改写的文件复制到临时目录，供失败回滚"""
    bak = tempfile.mkdtemp(prefix="lsfg-backup-")
    saved = []
    for p in paths:
        if os.path.exists(p):
            dst = os.path.join(bak, "%02d-%s" % (len(saved), os.path.basename(p)))
            try:
                shutil.copy2(p, dst)
                saved.append((p, dst))
                continue
            except OSError as e:
                logger.warning("backup %s failed: %s" % (p, e))
                shutil.rmtree(bak, ignore_errors=True)
                raise
        saved.append((p, None))
    return bak, saved


def _restore_files(saved):
    """按备份回滚；原本不存在的文件直接删掉"""
    for p, dst in saved:
        try:
            if dst is None:
                if os.path.exists(p):
                    os.remove(p)
            elif os.path.exists(dst):
                shutil.copy2(dst, p)
        except OSError as e:
            logger.warning("restore %s failed: %s" % (p, e))


def _install_payload():
    """下载官方最新 release 并解到 ~/.local（层 + CLI + UI 同一个包）

    版本下限：MIN_LSFG_VERSION 以下的包一律不装（构建站给的低版本直接中止），
    装完发现实际版本低于下限则用安装前的备份回滚，不留一个更旧的层在系统里。
    """
    log = []
    tmpdir = None
    try:
        rel = _latest_release()
        url = urljoin(BUILD_INDEX, rel["file"])
        log.append("目标包: %s（%s）" % (rel["file"], rel.get("version") or "未知版本"))
        if _below_min(rel.get("version")):
            raise RuntimeError(
                "构建站最新版 %s 低于插件要求的最低版 %s，已中止安装（不降级）"
                % (rel["version"], MIN_LSFG_VERSION)
            )

        tmpdir = tempfile.mkdtemp(prefix="lsfg-install-")
        tar_path = os.path.join(tmpdir, os.path.basename(rel["file"]))
        log.append("下载中…")
        req = urllib.request.Request(url, headers={"User-Agent": "lsfg-manager/0.1"})
        with urllib.request.urlopen(req, timeout=120) as r, open(tar_path, "wb") as f:
            while True:
                chunk = r.read(1 << 16)
                if not chunk:
                    break
                f.write(chunk)
        log.append("下载完成: %.1f KB" % (os.path.getsize(tar_path) / 1024.0))

        st_home = os.stat(USER_HOME)
        bak, saved = _backup_files([CLI, UI, LAYER_SO, LAYER_JSON])
        try:
            written = _extract_release(tar_path, LOCAL_PREFIX, st_home.st_uid, st_home.st_gid)
            log.append("已解压 %d 项到 %s" % (len(written), LOCAL_PREFIX))

            _cache["health"] = None
            _cache["t"] = 0
            _ui_cache["key"] = None
            _ui_cache["version"] = None

            st = _layer_status()
            ui = _ui_status()
            installed = st.get("version")
            if _below_min(installed):
                _restore_files(saved)
                _cache["health"] = None
                _cache["t"] = 0
                _ui_cache["key"] = None
                _ui_cache["version"] = None
                raise RuntimeError(
                    "安装后层版本 %s 低于最低要求 %s，已回滚到原版本"
                    % (installed or "未知", MIN_LSFG_VERSION)
                )
            log.append(
                "安装后检测: 层=%s UI=%s CLI=%s（下限 %s）"
                % (
                    installed or "?",
                    "已装 %s" % (ui.get("version") or "?") if ui.get("found") else "缺失",
                    st.get("cli_version") or "?",
                    MIN_LSFG_VERSION,
                )
            )
            return {"ok": True, "log": log, "version": rel.get("version"), "status": st, "ui": ui}
        finally:
            shutil.rmtree(bak, ignore_errors=True)
    except Exception as e:
        logger.exception("install_lsfg failed")
        log.append("失败: %s" % e)
        return {"ok": False, "log": log, "error": str(e)}
    finally:
        if tmpdir:
            shutil.rmtree(tmpdir, ignore_errors=True)


class Plugin:
    @classmethod
    async def _main(cls):
        logger.info("[lsfg-manager] backend loaded, user home = %s" % USER_HOME)

    @classmethod
    async def _unload(cls):
        logger.info("[lsfg-manager] backend unloaded")

    @classmethod
    async def get_status(cls):
        # healthcheck 子进程 + 16MB 二进制读取都在里面，必须离开事件循环
        try:
            return await asyncio.to_thread(_status_payload)
        except Exception as e:
            logger.exception("get_status failed")
            return {"ok": False, "error": str(e)}

    @classmethod
    async def get_launcher(cls):
        """确保启动器存在，返回要写进启动项的字符串前缀"""
        try:
            return await asyncio.to_thread(_launcher_payload)
        except Exception as e:
            logger.exception("ensure runner failed")
            # 启动器文件已经在了就别把整个面板搞灰：令牌还是那个路径，配置区照常能用
            if os.path.exists(RUNNER):
                return {
                    "ok": True,
                    "path": RUNNER,
                    "token": RUNNER,
                    "warning": "启动器已存在，但本次检查失败：%s" % e,
                }
            return {"ok": False, "error": str(e), "path": None, "token": None}

    @classmethod
    async def get_game_config(cls, appid: int):
        """返回本游戏的生效配置：有自己的就用它，没有就走 default"""
        try:
            store = _load_store()
            own = store["games"].get(str(appid))
            return {
                "ok": True,
                "appid": appid,
                "config": own or store["default"],
                "explicit": own is not None,
                "default": store["default"],
                "hud": _hud_visible(),
            }
        except Exception as e:
            return {"ok": False, "error": str(e)}

    @classmethod
    async def set_game_config(cls, appid: int, config: dict, name: str = ""):
        """改本游戏配置；还没有独立配置时以 default 为底新建一份"""
        try:
            store = _load_store()
            key = str(appid)
            cur = dict(store["games"].get(key) or store["default"])
            cur.update(config or {})
            if name:
                cur["name"] = name
            store["games"][key] = _norm_entry(cur)
            _save_store(store)
            return {"ok": True, "appid": appid, "config": store["games"][key], "explicit": True}
        except Exception as e:
            logger.exception("set_game_config failed")
            return {"ok": False, "error": str(e)}

    @classmethod
    async def delete_game_config(cls, appid: int):
        """删掉本游戏的独立配置，回到 default"""
        try:
            store = _load_store()
            store["games"].pop(str(appid), None)
            _save_store(store)
            return {"ok": True, "appid": appid, "config": store["default"], "explicit": False}
        except Exception as e:
            logger.exception("delete_game_config failed")
            return {"ok": False, "error": str(e)}

    @classmethod
    async def get_default_config(cls):
        try:
            store = _load_store()
            return {"ok": True, "config": store["default"]}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    @classmethod
    async def set_default_config(cls, config: dict):
        try:
            store = _load_store()
            cur = dict(store["default"])
            cur.update(config or {})
            store["default"] = _norm_entry(cur)
            _save_store(store)
            return {"ok": True, "config": store["default"]}
        except Exception as e:
            logger.exception("set_default_config failed")
            return {"ok": False, "error": str(e)}

    @classmethod
    async def list_game_configs(cls):
        try:
            store = _load_store()
            items = []
            for key, val in sorted(store["games"].items()):
                item = dict(val)
                item["appid"] = key
                items.append(item)
            return {"ok": True, "games": items, "default": store["default"], "hud": _hud_visible()}
        except Exception as e:
            return {"ok": False, "error": str(e)}

    @classmethod
    async def set_hud(cls, visible: bool):
        """手动拉起 / 收起 HUD：只改 MangoHud 配置文件，运行中的游戏立刻生效"""
        try:
            path = _write_hud_conf(bool(visible))
            return {"ok": True, "visible": bool(visible), "path": path}
        except Exception as e:
            logger.exception("set_hud failed")
            return {"ok": False, "error": str(e)}

    @classmethod
    async def install_lsfg(cls):
        """下载官方最新 release 并解到 ~/.local；下载/解压都是同步阻塞活，丢线程"""
        return await asyncio.to_thread(_install_payload)

    @classmethod
    async def open_ui(cls):
        """以登录用户身份拉起官方 UI 面板（后端是 root，必须降权）"""
        try:
            if not os.path.exists(UI):
                return {"ok": False, "error": "UI 未安装"}
            env_cmd = [
                "sudo",
                "-u",
                os.path.basename(USER_HOME),
                "env",
                "DISPLAY=%s" % os.environ.get("DISPLAY", ":0"),
                "XAUTHORITY=%s/.Xauthority" % USER_HOME,
                UI,
            ]
            subprocess.Popen(env_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return {"ok": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}
