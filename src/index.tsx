import { definePlugin, staticClasses } from "@decky/api";
import { DropdownItem, Focusable, PanelSection, PanelSectionRow, SliderField, ToggleField } from "@decky/ui";
import { call, toaster } from "@decky/api";
import { findModuleByExport } from "@decky/ui";
import { useEffect, useMemo, useState } from "react";
import { FaGamepad } from "react-icons/fa";
import type { ReactNode } from "react";

const RUNNER_TOKEN = "~/.local/bin/lsfg-run %command%";

/** 从 Steam 客户端拿「当前游戏」——和 MAKO 一样走 SteamClient.Apps.GetLaunchOptionsForApp */
function useSteamAppId(): number | null {
  const [appId, setAppId] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;

    const read = () => {
      try {
        const sc = (window as any).SteamClient;
        const fn = sc?.Apps?.GetLaunchOptionsForApp;
        if (!fn) return;
        const res = fn();
        const id = Number(res?.unAppID ?? res?.appid ?? res?.nAppID);
        if (alive && Number.isFinite(id) && id > 0) setAppId(id);
      } catch (_e) {
        /* 读不到就保持 null，面板照常能用 */
      }
    };

    read();
    const timer = window.setInterval(read, 3000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, []);

  return appId;
}

/** Steam 的「应用名」——用于把 appid 变成人类看得懂的名字 */
function useAppName(appId: number | null): string | null {
  const [name, setName] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setName(null);
    if (!appId) return;
    (async () => {
      try {
        const mod: any = findModuleByExport(
          (e: any) => e?.GetAppNameForGameID || e?.GetAppName
        );
        if (!mod) return;
        const fn = mod.GetAppNameForGameID || mod.GetAppName;
        const res = fn.call(mod, appId);
        const resolved = res && typeof res.then === "function" ? await res : res;
        if (alive && typeof resolved === "string" && resolved.trim()) {
          setName(resolved.trim());
        }
      } catch (_e) {
        /* 取不到名字不影响功能 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [appId]);

  return name;
}

/** 给启动项加 / 删 `~/.local/bin/lsfg-run %command%`（整行写，不动用户已有参数） */
function useLaunchOptions(appId: number | null) {
  const [enabled, setEnabled] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);

  const read = (id: number) => {
    try {
      const sc = (window as any).SteamClient;
      const res = sc?.Apps?.GetLaunchOptionsForApp?.(id);
      const opts = String(res?.strLaunchOptions ?? res ?? "");
      setEnabled(opts.includes("lsfg-run"));
    } catch (_e) {
      setEnabled(false);
    }
  };

  useEffect(() => {
    if (appId) read(appId);
  }, [appId]);

  const toggle = async () => {
    if (!appId || busy) return;
    setBusy(true);
    try {
      const sc = (window as any).SteamClient;
      const res = sc?.Apps?.GetLaunchOptionsForApp?.(appId);
      const cur = String(res?.strLaunchOptions ?? res ?? "");
      const lines = cur
        .split("\n")
        .map((s: string) => s.trim())
        .filter((s: string) => s && !s.includes("lsfg-run"));
      const setFn = sc?.Apps?.SetLaunchOptions;
      if (!setFn) {
        toaster.toast({ title: "LTFG-VK", body: "Steam 客户端接口不可用，无法修改启动项" });
        return;
      }
      if (!enabled) lines.push(RUNNER_TOKEN);
      const next = lines.join(" ").trim();
      const r = setFn(appId, next);
      if (r && typeof r.then === "function") await r;
      setEnabled(!enabled);
    } catch (e) {
      toaster.toast({ title: "LTFG-VK", body: String(e) });
    } finally {
      setBusy(false);
    }
  };

  return { enabled, busy, toggle };
}

interface LayerStatus {
  found: boolean;
  version?: string | null;
  cli_version?: string | null;
  detail?: string[];
  issues?: string[];
  min_version?: string;
  outdated?: boolean;
}

interface LosslessStatus {
  found: boolean;
  version?: string | null;
  path?: string | null;
  detail?: string[];
  requires_purchase?: boolean;
}

interface UiStatus {
  found: boolean;
  version?: string | null;
  version_source?: "binary" | "inferred" | null;
  detail?: string[];
}

interface ConfigSummary {
  found: boolean;
  profiles: number;
  names: string[];
}

interface StatusPayload {
  ok: boolean;
  lossless?: LosslessStatus;
  layer?: LayerStatus;
  ui?: UiStatus;
  config?: ConfigSummary;
  hints?: string[];
  health_ok?: boolean;
  health_raw?: string;
  error?: string;
}

interface GameConfig {
  enabled: boolean;
  multiplier: number;
  flow: number;
  lock_fps: number;
  name?: string;
}

interface GameItem extends GameConfig {
  appid: string;
}

const DEFAULT_CFG: GameConfig = { enabled: true, multiplier: 1, flow: 0.8, lock_fps: 0 };

const statusIcon = (ok?: boolean) => (ok ? "\u2713" : "\u2717");

function Dot({ ok, text }: { ok: boolean; text: string }) {
  return (
    <div style={{ display: "flex", gap: 6, alignItems: "baseline", fontSize: 12, lineHeight: "18px" }}>
      <span style={{ color: ok ? "#59bf40" : "#d94126", flex: "0 0 auto" }}>{statusIcon(ok)}</span>
      <span style={{ opacity: 0.9 }}>{text}</span>
    </div>
  );
}

function StatusBlock() {
  const [status, setStatus] = useState<StatusPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [log, setLog] = useState<string[]>([]);
  const [showRaw, setShowRaw] = useState(false);

  const refresh = async () => {
    setLoading(true);
    try {
      const res = await call<[], StatusPayload>("get_status");
      setStatus(res);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    refresh();
  }, []);

  const doInstall = async () => {
    setInstalling(true);
    setLog(["开始安装…"]);
    try {
      // 后端会把下载 / 解压 / healthcheck 都丢线程，可能拖几十秒；前端必须把进度
      // 和失败原因完整展示出来，不能让按钮“点下去没反应”
      const res = await call<[], { ok: boolean; log?: string[]; error?: string; version?: string }>(
        "install_lsfg"
      );
      const lines = res?.log || [];
      setLog(lines.length ? lines : [res?.ok ? "完成" : "失败（无日志）"]);
      if (res?.ok) {
        toaster.toast({ title: "LTFG-VK", body: "lsfg-vk 安装完成" + (res.version ? "（" + res.version + "）" : "") });
      } else {
        toaster.toast({ title: "LTFG-VK", body: "安装失败：" + (res?.error || "见面板日志") });
      }
    } catch (e) {
      setLog(["调用失败: " + String(e)]);
      toaster.toast({ title: "LTFG-VK", body: "安装调用失败: " + String(e) });
    } finally {
      setInstalling(false);
      refresh();
    }
  };

  const lossless = status?.lossless;
  const layer = status?.layer;
  const ui = status?.ui;
  const cfg = status?.config;
  const hints = status?.hints || [];

  return (
    <PanelSection title="依赖与状态">
      <PanelSectionRow>
        <div style={{ fontSize: 11, opacity: 0.7 }}>
          小黄鸭 {statusIcon(lossless?.found)} · lsfg-vk 层 {statusIcon(layer?.found)} · UI{" "}
          {statusIcon(ui?.found)}
          {loading ? " · 刷新中…" : ""}
        </div>
      </PanelSectionRow>

      <PanelSectionRow>
        <Dot
          ok={!!lossless?.found}
          text={
            "Lossless Scaling" +
            (lossless?.found ? "（" + (lossless.version || "版本未知") + "）" : "（未装，插帧必装，付费应用）")
          }
        />
        <Dot
          ok={!!layer?.found}
          text={
            "lsfg-vk 层 " +
            (layer?.version || "版本未知") +
            (layer?.min_version ? "（最低 " + layer.min_version + "）" : "")
          }
        />
        <Dot
          ok={!!ui?.found}
          text={
            "lsfg-vk UI " +
            (ui?.version || "版本未知") +
            (ui?.version_source === "inferred" ? "（推断）" : "")
          }
        />
      </PanelSectionRow>

      {layer?.outdated ? (
        <PanelSectionRow>
          <div style={{ fontSize: 12, color: "#d94126" }}>
            层版本低于插件要求的最低版 {layer?.min_version}，请先安装 / 修复 lsfg-vk
          </div>
        </PanelSectionRow>
      ) : null}

      <PanelSectionRow>
        <div style={{ display: "flex", gap: 8 }}>
          <Focusable
            onActivate={() => refresh()}
            style={{
              flex: 1,
              padding: "6px 0",
              textAlign: "center",
              borderRadius: 2,
              background: "rgba(255,255,255,0.08)",
              fontSize: 12,
            }}
          >
            {loading ? "刷新中…" : "重新检测"}
          </Focusable>
          <Focusable
            onActivate={() => (installing ? null : doInstall())}
            style={{
              flex: 1,
              padding: "6px 0",
              textAlign: "center",
              borderRadius: 2,
              background: installing ? "rgba(255,255,255,0.04)" : "rgba(89,191,64,0.25)",
              fontSize: 12,
              opacity: installing ? 0.6 : 1,
            }}
          >
            {installing ? "安装中…" : "安装 / 修复 lsfg-vk"}
          </Focusable>
        </div>
      </PanelSectionRow>

      {log.length ? (
        <PanelSectionRow>
          <div
            style={{
              fontSize: 10,
              lineHeight: "14px",
              fontFamily: "monospace",
              opacity: 0.75,
              whiteSpace: "pre-wrap",
              maxHeight: 120,
              overflowY: "auto",
            }}
          >
            {log.join("\n")}
          </div>
        </PanelSectionRow>
      ) : null}

      {hints.length ? (
        <PanelSectionRow>
          <div style={{ fontSize: 10, opacity: 0.6, lineHeight: "14px" }}>
            {hints.slice(0, 4).map((h, i) => (
              <div key={i}>· {h}</div>
            ))}
          </div>
        </PanelSectionRow>
      ) : null}

      {cfg?.found ? (
        <PanelSectionRow>
          <div style={{ fontSize: 10, opacity: 0.5 }}>
            官方配置文件：{cfg.profiles} 个 profile
          </div>
        </PanelSectionRow>
      ) : null}

      <PanelSectionRow>
        <div
          onClick={() => setShowRaw(!showRaw)}
          style={{ fontSize: 10, opacity: 0.45, cursor: "pointer" }}
        >
          {showRaw ? "收起 healthcheck 原始输出" : "查看 healthcheck 原始输出"}
        </div>
        {showRaw ? (
          <div
            style={{
              fontSize: 10,
              fontFamily: "monospace",
              whiteSpace: "pre-wrap",
              opacity: 0.6,
              maxHeight: 140,
              overflowY: "auto",
            }}
          >
            {status?.health_raw || "（空）"}
          </div>
        ) : null}
      </PanelSectionRow>
    </PanelSection>
  );
}

/** 一组参数控件（插帧 / 倍率 / flow / 锁帧）。前端只做“脏值”聚合，保存交给上层 */
function ConfigEditor({
  value,
  onChange,
  showLockHint = true,
}: {
  value: GameConfig;
  onChange: (patch: Partial<GameConfig>) => void;
  showLockHint?: boolean;
}) {
  return (
    <>
      <PanelSectionRow>
        <ToggleField
          label="插帧"
          description="关掉则层不加载（DISABLE_LSFGVK=1），开了才按下面的倍率生成"
          checked={!!value.enabled}
          onChange={(v: boolean) => onChange({ enabled: v })}
        />
      </PanelSectionRow>

      <PanelSectionRow>
        <SliderField
          label={`倍率 ×${value.multiplier}`}
          description="×1 = 层在但不插帧（对比用）"
          min={1}
          max={5}
          step={1}
          value={value.multiplier}
          showValue={false}
          onChange={(v: number) => onChange({ multiplier: v })}
        />
      </PanelSectionRow>

      <PanelSectionRow>
        <SliderField
          label={`Flow ${value.flow.toFixed(2)}`}
          description="插帧 flow scale：越低越快、越高越稳"
          min={0.25}
          max={1}
          step={0.05}
          value={value.flow}
          showValue={false}
          onChange={(v: number) => onChange({ flow: Number(v.toFixed(2)) })}
        />
      </PanelSectionRow>

      <PanelSectionRow>
        <SliderField
          label={value.lock_fps > 0 ? `锁帧 ${value.lock_fps} FPS` : "锁帧 不限"}
          description={
            showLockHint
              ? "锁的是游戏自己的真实帧率（DXVK / VKD3D 帧率上限），插帧后的总帧 = 它 × 倍率；改了要重进游戏"
              : undefined
          }
          min={0}
          max={240}
          step={10}
          value={value.lock_fps}
          showValue={false}
          onChange={(v: number) => onChange({ lock_fps: v })}
        />
      </PanelSectionRow>
    </>
  );
}

/** 配置区：下拉选「默认」或某个已保存的游戏配置，同一时刻只渲染一套参数 */
function ConfigSection() {
  const currentAppId = useSteamAppId();
  const currentName = useAppName(currentAppId);

  const [store, setStore] = useState<{ default: GameConfig; games: GameItem[] } | null>(null);
  // 选中的配置项："default" 或 appid 字符串。存在组件外层的 state 里，
  // 不跟着 store 一起被刷新覆盖，否则每次保存后下拉会自动弹回默认项
  const [selected, setSelected] = useState<string>("default");
  const [draft, setDraft] = useState<GameConfig | null>(null);
  const [nameDraft, setNameDraft] = useState<string>("");
  // 参数控件重挂载用：换配置 / 保存成功后变一次，让 slider 的本地状态跟着新值走
  const [ctrKey, setCtrKey] = useState(0);
  const [busy, setBusy] = useState(false);

  const listAll = async () => {
    const res = await call<[], { ok: boolean; default?: GameConfig; games?: GameItem[] }>(
      "list_game_configs"
    );
    if (res?.ok) {
      setStore({ default: res.default || DEFAULT_CFG, games: res.games || [] });
      return { default: res.default || DEFAULT_CFG, games: res.games || [] };
    }
    return null;
  };

  const pick = (key: string, data?: { default: GameConfig; games: GameItem[] }) => {
    const src = data || store;
    if (!src) return;
    setSelected(key);
    const game = src.games.find((g) => String(g.appid) === key);
    setDraft({ ...(game || src.default) });
    setNameDraft(game?.name || "");
    setCtrKey((k) => k + 1);
  };

  useEffect(() => {
    (async () => {
      const data = await listAll();
      if (data) pick("default", data);
    })();
  }, []);

  const games = store?.games || [];
  const selectedGame = useMemo(
    () => games.find((g) => String(g.appid) === selected) || null,
    [games, selected]
  );

  const labelOf = (g: GameItem) => `${g.name || "App " + g.appid}（${g.appid}）`;

  const save = async () => {
    if (!draft || busy) return;
    setBusy(true);
    try {
      if (selected === "default") {
        const res = await call<[GameConfig], { ok: boolean; config?: GameConfig; error?: string }>(
          "set_default_config",
          draft
        );
        if (!res?.ok) {
          toaster.toast({ title: "LTFG-VK", body: "保存失败：" + (res?.error || "未知错误") });
          return;
        }
      } else {
        const res = await call<
          [number, GameConfig, string],
          { ok: boolean; config?: GameConfig; error?: string }
        >("set_game_config", Number(selected), draft, nameDraft);
        if (!res?.ok) {
          toaster.toast({ title: "LTFG-VK", body: "保存失败：" + (res?.error || "未知错误") });
          return;
        }
      }
      const data = await listAll();
      if (data) pick(selected, data);
      toaster.toast({ title: "LTFG-VK", body: "已保存" });
    } finally {
      setBusy(false);
    }
  };

  const forkForGame = async () => {
    if (!currentAppId || !store || busy) return;
    setBusy(true);
    try {
      const base = draft || store.default;
      const res = await call<
        [number, GameConfig, string],
        { ok: boolean; config?: GameConfig; error?: string }
      >("set_game_config", currentAppId, base, currentName || "");
      if (!res?.ok) {
        toaster.toast({ title: "LTFG-VK", body: "保存失败：" + (res?.error || "未知错误") });
        return;
      }
      const data = await listAll();
      if (data) pick(String(currentAppId), data);
      toaster.toast({ title: "LTFG-VK", body: "已为当前游戏保存独立配置" });
    } finally {
      setBusy(false);
    }
  };

  const removeSelected = async () => {
    if (selected === "default" || busy) return;
    setBusy(true);
    try {
      await call<[number], unknown>("delete_game_config", Number(selected));
      const data = await listAll();
      if (data) pick("default", data);
      toaster.toast({ title: "LTFG-VK", body: "已删除该游戏配置，回到默认" });
    } finally {
      setBusy(false);
    }
  };

  const items: ReactNode[] = [
    <DropdownItem key="default" onClick={() => pick("default")}>
      {"默认（所有未单独配置的游戏）"}
    </DropdownItem>,
    ...games.map((g) => (
      <DropdownItem key={g.appid} onClick={() => pick(String(g.appid))}>
        {labelOf(g)}
      </DropdownItem>
    )),
  ];

  const selectedLabel =
    selected === "default"
      ? "默认（所有未单独配置的游戏）"
      : selectedGame
      ? labelOf(selectedGame)
      : "App " + selected;

  return (
    <PanelSection title="参数配置">
      <PanelSectionRow>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12 }}>
          <span style={{ opacity: 0.7 }}>配置</span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <DropdownItem>{selectedLabel}</DropdownItem>
          </div>
        </div>
        {/* 下拉的展开靠点进去的 DropdownItem 自身；这里把可选项渲染成列表，
            保证手柄也能逐个选中（和 MAKO 一样用 Focusable 包一层） */}
        <Focusable style={{ display: "flex", flexDirection: "column" }}>{items}</Focusable>
      </PanelSectionRow>

      <PanelSectionRow>
        <div style={{ fontSize: 10, opacity: 0.55, lineHeight: "14px" }}>
          当前游戏：{currentAppId ? (currentName ? currentName + "（" : "App ") + currentAppId + "）" : "未检测到（在游戏里打开本面板即可）"}
        </div>
      </PanelSectionRow>

      {draft ? (
        <ConfigEditor
          key={ctrKey}
          value={draft}
          onChange={(patch) => setDraft((d) => (d ? { ...d, ...patch } : d))}
        />
      ) : null}

      {selected !== "default" ? (
        <PanelSectionRow>
          <div style={{ fontSize: 10, opacity: 0.55 }}>
            <span style={{ opacity: 0.7 }}>名称</span>
            <input
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              placeholder="给这份配置起个名字（可空）"
              style={{
                width: "100%",
                marginTop: 4,
                padding: "4px 6px",
                fontSize: 12,
                borderRadius: 2,
                border: "1px solid rgba(255,255,255,0.15)",
                background: "rgba(0,0,0,0.25)",
                color: "inherit",
              }}
            />
          </div>
        </PanelSectionRow>
      ) : null}

      <PanelSectionRow>
        <Focusable
          onActivate={() => save()}
          style={{
            padding: "6px 0",
            textAlign: "center",
            borderRadius: 2,
            background: busy ? "rgba(255,255,255,0.04)" : "rgba(89,191,64,0.25)",
            fontSize: 12,
            opacity: busy ? 0.6 : 1,
          }}
        >
          {busy ? "处理中…" : "保存"}
        </Focusable>
      </PanelSectionRow>

      <PanelSectionRow>
        <div style={{ fontSize: 10, opacity: 0.55 }}>
          倍率 / Flow 运行中即时生效 · 插帧开关和锁帧要重进游戏
        </div>
      </PanelSectionRow>

      <PanelSectionRow>
        <Focusable
          onActivate={() => forkForGame()}
          style={{
            padding: "6px 0",
            textAlign: "center",
            borderRadius: 2,
            background: "rgba(255,255,255,0.08)",
            fontSize: 12,
            opacity: currentAppId && !busy ? 1 : 0.5,
          }}
        >
          {currentAppId
            ? "为当前游戏保存配置" + (currentName ? "（" + currentName + "）" : "（" + currentAppId + "）")
            : "为当前游戏保存配置（未检测到游戏）"}
        </Focusable>
      </PanelSectionRow>

      {selected !== "default" ? (
        <PanelSectionRow>
          <Focusable
            onActivate={() => removeSelected()}
            style={{
              padding: "6px 0",
              textAlign: "center",
              borderRadius: 2,
              background: "rgba(217,65,38,0.22)",
              fontSize: 12,
              opacity: busy ? 0.6 : 1,
            }}
          >
            {"删除这份配置（回到默认）"}
          </Focusable>
        </PanelSectionRow>
      ) : null}
    </PanelSection>
  );
}

function Content() {
  const appId = useSteamAppId();
  const appName = useAppName(appId);
  const opt = useLaunchOptions(appId);

  return (
    <>
      <PanelSection title="本游戏">
        <PanelSectionRow>
          <div style={{ fontSize: 11, opacity: 0.7, marginBottom: 4 }}>
            当前游戏：{appId ? ((appName || "App ") + "（" + appId + "）") : "未在游戏内（可先只管默认配置）"}
          </div>
        </PanelSectionRow>
        <PanelSectionRow>
          <Focusable
            onActivate={() => opt.toggle()}
            style={{
              padding: "6px 0",
              textAlign: "center",
              borderRadius: 2,
              background: opt.enabled ? "rgba(217,65,38,0.22)" : "rgba(89,191,64,0.25)",
              fontSize: 12,
              opacity: appId && !opt.busy ? 1 : 0.5,
            }}
          >
            {opt.busy
              ? "处理中…"
              : opt.enabled
              ? "移除本游戏的启动项（恢复原样）"
              : "添加启动项到本游戏"}
          </Focusable>
        </PanelSectionRow>
        <PanelSectionRow>
          <div style={{ fontSize: 10, opacity: 0.5, lineHeight: "14px" }}>
            写入的是整行 {RUNNER_TOKEN}；不加这一步插件不会插手这个游戏
          </div>
        </PanelSectionRow>
      </PanelSection>

      <ConfigSection />
      <StatusBlock />
    </>
  );
}

export default definePlugin(() => {
  return {
    name: "LTFG-VK",
    title: <div className={staticClasses.Title}>LTFG-VK</div>,
    content: <Content />,
    icon: <FaGamepad />,
    onDismount() {},
  };
});
