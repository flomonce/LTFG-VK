import * as React from "react";
import { useEffect, useRef, useState } from "react";
import { callable } from "@decky/api";
import {
  PanelSection,
  PanelSectionRow,
  ButtonItem,
  Field,
  ToggleField,
  SliderField,
  Dropdown,
  Focusable,
  staticClasses,
  definePlugin,
  Router,
} from "@decky/ui";

/* ------------------------------------------------------------------- 接口 */

type GameCfg = { enabled: boolean; multiplier: number; flow: number; lock_fps: number; name?: string };
type GameItem = GameCfg & { appid: string };

type GameState = {
  ok: boolean;
  config?: GameCfg;
  explicit?: boolean;
  default?: GameCfg;
  hud?: boolean;
  error?: string;
};

type Comp = {
  found: boolean;
  version?: string | null;
  /** "binary" = 从二进制里读到的真实版本；"inferred" = 按同包推出的，不是确认过的 */
  version_source?: string | null;
  path?: string | null;
};
type Status = { ok: boolean; error?: string; lossless?: Comp; layer?: Comp; ui?: Comp; hints?: string[] };
type ListRet = { ok: boolean; games?: GameItem[]; default?: GameCfg; error?: string };

const getStatus = callable<[], Status>("get_status");
const installLsfg = callable<[], { ok: boolean; log?: string[]; error?: string }>("install_lsfg");
const getLauncher = callable<[], { ok: boolean; token?: string | null; error?: string }>("get_launcher");
const getGameConfig = callable<[number], GameState>("get_game_config");
const setGameConfig = callable<[number, Partial<GameCfg>, string], GameState>("set_game_config");
const deleteGameConfig = callable<[number], GameState>("delete_game_config");
const setDefaultConfig = callable<[Partial<GameCfg>], { ok: boolean; config?: GameCfg; error?: string }>(
  "set_default_config",
);
const listGameConfigs = callable<[], ListRet>("list_game_configs");
const setHud = callable<[boolean], { ok: boolean; visible?: boolean; error?: string }>("set_hud");

const GREEN = "#3ddc84";
const RED = "#ff6b6b";
const DIM = "#8b929a";
const AMBER = "#f0b429";

const FALLBACK: GameCfg = { enabled: true, multiplier: 1, flow: 0.8, lock_fps: 0 };

/* 面板会因 Router 更新被重建，选中项必须记在组件外，否则每次都被重选回命中的那份 */
let stickyFor = "";
let stickyTarget: string | null = null;

function steamApps(): any {
  return (window as any).SteamClient?.Apps;
}

/* 启动项里只放我们自己的启动器（`~/.local/bin/lsfg-run %command%`），
   倍率 / flow / 锁帧全在后端每游戏配置里，启动项只被"接管"一次就够。 */

function stripToken(s: string, token: string): string {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return s
    .replace(new RegExp(`(^|\\s)${esc}(?=\\s|$)`, "g"), "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function hasToken(s: string, token: string): boolean {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|\\s)${esc}(?=\\s|$)`).test(s);
}

function insertToken(s: string, token: string): string {
  const base = stripToken(s, token);
  const i = base.indexOf("%command%");
  if (i < 0) return base ? `${base} ${token} %command%` : `${token} %command%`;
  const head = base.slice(0, i).trim();
  return `${head ? head + " " : ""}${token} ${base.slice(i)}`;
}

/* ------------------------------------------------------------------ 小部件 */

/* 四条参数：整个面板同一时刻只出现一套 */
function CfgRows({ cfg, onPatch, disabled }: { cfg: GameCfg; onPatch: (p: Partial<GameCfg>) => void; disabled?: boolean }) {
  return (
    <>
      <PanelSectionRow>
        <ToggleField
          label="插帧"
          checked={cfg.enabled}
          disabled={disabled}
          onChange={(v: boolean) => onPatch({ enabled: v })}
        />
      </PanelSectionRow>

      <PanelSectionRow>
        <Field label="倍率" childrenLayout="below">
          <div style={{ display: "flex", gap: 6, opacity: disabled ? 0.45 : 1 }}>
            {[1, 2, 3, 4, 5].map((m) => {
              const active = cfg.multiplier === m;
              return (
                <Focusable
                  key={m}
                  style={{ flex: 1 }}
                  onActivate={() => {
                    if (disabled) return;
                    onPatch({ enabled: true, multiplier: m });
                  }}
                >
                  <div
                    onClick={() => {
                      if (disabled) return;
                      onPatch({ enabled: true, multiplier: m });
                    }}
                    style={{
                      textAlign: "center",
                      padding: "6px 0",
                      borderRadius: 6,
                      fontSize: "0.9em",
                      cursor: disabled ? "default" : "pointer",
                      background: active ? "rgba(26,159,255,0.30)" : "rgba(255,255,255,0.07)",
                      border: active
                        ? "1px solid rgba(26,159,255,0.85)"
                        : "1px solid rgba(255,255,255,0.12)",
                    }}
                  >
                    x{m}
                  </div>
                </Focusable>
              );
            })}
          </div>
        </Field>
      </PanelSectionRow>

      <PanelSectionRow>
        <SliderField
          label="Flow"
          value={cfg.flow}
          min={0.25}
          max={1}
          step={0.05}
          showValue
          disabled={disabled}
          onChange={(v: number) => onPatch({ flow: v })}
        />
      </PanelSectionRow>

      <PanelSectionRow>
        <SliderField
          label="锁帧"
          value={cfg.lock_fps}
          min={0}
          max={120}
          step={1}
          showValue
          disabled={disabled}
          onChange={(v: number) => onPatch({ lock_fps: v })}
        />
      </PanelSectionRow>
    </>
  );
}

function Hint({ children, color = DIM }: { children: React.ReactNode; color?: string }) {
  return (
    <PanelSectionRow>
      <Field childrenLayout="below">
        <div style={{ fontSize: "0.72em", color }}>{children}</div>
      </Field>
    </PanelSectionRow>
  );
}

/* ------------------------------------------------------- 参数编辑（一套） */

/* 「配置」下拉枚举所有已存在的配置（默认 + 每个存过的游戏），选中谁就编辑谁；
   当前游戏没独立配置时，给一个「为当前游戏保存配置」把它从默认里摘出来。 */
function EditSection({ onChanged }: { onChanged: () => void }) {
  const running = (Router as any).MainRunningApp as { appid?: number; display_name?: string } | null;
  const appid = running?.appid;
  const gameName = running?.display_name || (appid ? `appid ${appid}` : "");
  const runKey = appid ? String(appid) : "";

  const [target, setTarget] = useState("default");
  const [token, setToken] = useState<string | null>(null);
  const [lo, setLo] = useState<string | null>(null);
  const [isShortcut, setIsShortcut] = useState(false);
  const [defaultCfg, setDefaultCfg] = useState<GameCfg>(FALLBACK);
  const [games, setGames] = useState<GameItem[]>([]);
  const [explicit, setExplicit] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const timer = useRef<any>(null);

  useEffect(() => {
    getLauncher()
      .then((r) => {
        if (r?.ok && r.token) setToken(r.token);
        else setErr(r?.error || "启动器不可用");
      })
      .catch((e: any) => setErr(String(e?.message || e)));
  }, []);

  const loadConfigs = () =>
    listGameConfigs()
      .then((r) => {
        if (!r?.ok) return;
        setGames(r.games || []);
        if (r.default) setDefaultCfg(r.default);
      })
      .catch(() => {});

  // 切换游戏时：重选下拉项（有独立配置就选它，否则选默认）
  useEffect(() => {
    setReady(false);
    setGames([]);
    setLo(null);
    setExplicit(false);
    Promise.all([
      listGameConfigs().catch(() => null),
      appid ? getGameConfig(appid).catch(() => null) : Promise.resolve(null),
    ]).then(([list, own]) => {
      const listGames: GameItem[] = (list && list.ok && list.games) || [];
      const def = (list && list.default) || (own && own.default) || FALLBACK;
      setGames(listGames);
      setDefaultCfg(def);
      setExplicit(!!(own && own.ok && own.explicit));

      // 选中项：同一游戏内沿用上次选择（面板重建也不回弹），否则按命中规则
      let want =
        stickyFor === runKey && stickyTarget ? stickyTarget : own && own.explicit ? runKey : "default";
      if (want !== "default" && !listGames.some((g) => String(g.appid) === want)) want = "default";
      stickyFor = runKey;
      stickyTarget = want;
      setTarget(want);
      setReady(true);
    });

    const apps = steamApps();
    if (typeof apps?.RegisterForAppDetails !== "function") return;
    const reg = apps.RegisterForAppDetails(appid, (d: any) => {
      const sc = typeof d?.strShortcutExe === "string";
      const v = sc ? d?.strShortcutLaunchOptions : d?.strLaunchOptions;
      if (typeof v !== "string") return;
      setIsShortcut(sc);
      setLo(v);
    });
    return () => reg?.unregister?.();
  }, [appid]);

  const pick = (v: string) => {
    stickyFor = runKey;
    stickyTarget = v;
    setTarget(v);
  };

  const writeOptions = (next: string) => {
    const apps = steamApps();
    const setter = isShortcut ? apps?.SetShortcutLaunchOptions : apps?.SetAppLaunchOptions;
    if (typeof setter !== "function") {
      setErr("当前 Steam 不允许改启动项");
      return;
    }
    setLo(next);
    setter.call(apps, appid, next);
  };

  const save = (patch: Partial<GameCfg>) => {
    const isRunGame = !!runKey && target === runKey;
    const run = () => {
      if (target === "default") {
        setDefaultConfig(patch)
          .then((r) => {
            if (r?.ok && r.config) setDefaultCfg(r.config);
            onChanged();
          })
          .catch((e: any) => setErr(String(e?.message || e)));
      } else {
        const known = games.find((g) => String(g.appid) === target);
        const name = isRunGame ? gameName : known?.name || `appid ${target}`;
        setGameConfig(Number(target), patch, name)
          .then((r) => {
            if (r?.ok) {
              setExplicit(!!r.explicit);
              if (r.default) setDefaultCfg(r.default);
              loadConfigs();
              onChanged();
            } else if (r?.error) setErr(r.error);
          })
          .catch((e: any) => setErr(String(e?.message || e)));
      }
    };

    // 本地先变，滑块才跟手
    if (target === "default") {
      setDefaultCfg((prev) => ({ ...prev, ...patch }));
    } else {
      setGames((prev) => prev.map((g) => (String(g.appid) === target ? { ...g, ...patch } : g)));
    }
    if (isRunGame && patch.enabled && token && lo !== null && !hasToken(lo, token)) {
      writeOptions(insertToken(lo, token));
    }

    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(run, 220);
  };

  /* 把当前游戏从默认里摘出来：以现在生效的默认值为底建一份独立配置 */
  const fork = () => {
    if (!appid) return;
    setGameConfig(appid, { ...defaultCfg }, gameName)
      .then((r) => {
        if (r?.ok) {
          setExplicit(true);
          pick(runKey);
          loadConfigs();
          onChanged();
        }
      })
      .catch(() => {});
  };

  const added = !!token && lo !== null && hasToken(lo, token);
  const isRunGame = !!runKey && target === runKey;
  const editing =
    target === "default" ? defaultCfg : games.find((g) => String(g.appid) === target) || defaultCfg;
  const disabled = isRunGame && !added;
  const noGame = !appid;
  const selName =
    (isRunGame ? gameName : games.find((g) => String(g.appid) === target)?.name) || `appid ${target}`;

  // 下拉枚举：默认 + 所有存过的游戏
  const options = [
    { data: "default", label: "默认（未单独配置的游戏）" },
    ...games.map((g) => ({
      data: String(g.appid),
      label: g.name || `appid ${g.appid}`,
    })),
  ];

  if (!ready) {
    return (
      <PanelSection title={noGame ? "配置" : gameName}>
        <Hint>读取中…</Hint>
      </PanelSection>
    );
  }

  return (
    <PanelSection title={noGame ? "配置" : gameName}>
      {noGame ? null : (
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            onClick={() => {
              if (!token || lo === null) return;
              writeOptions(added ? stripToken(lo, token) : insertToken(lo, token));
            }}
            disabled={!token || lo === null}
          >
            <div style={{ fontWeight: 600 }}>
              {added ? "已接管启动项 · 点此还原" : "添加启动项到本游戏"}
            </div>
          </ButtonItem>
        </PanelSectionRow>
      )}

      <PanelSectionRow>
        <Field label="配置" childrenLayout="below">
          <Dropdown
            rgOptions={options}
            selectedOption={target}
            onChange={(o) => pick(String(o.data))}
          />
        </Field>
      </PanelSectionRow>

      <CfgRows key={target} cfg={editing} onPatch={(p) => save(p)} disabled={disabled} />

      <Hint color={target === "default" ? DIM : isRunGame ? (explicit ? GREEN : AMBER) : AMBER}>
        {target === "default"
          ? "改的是所有没单独配置的游戏"
          : isRunGame
            ? explicit
              ? "本游戏独立配置"
              : "跟随默认"
            : "正在改这份游戏的独立配置（当前没在跑它）"}
      </Hint>

      {noGame ? (
        <Hint>没游戏在跑 · 改动只保存，等该游戏下次启动生效</Hint>
      ) : disabled ? (
        <Hint color={AMBER}>没接管启动项 → 插件对本游戏不做任何事，先点上面按钮</Hint>
      ) : (
        <Hint>倍率 / Flow / HUD 运行中即时生效 · 插帧开关和锁帧要重进游戏</Hint>
      )}

      {!noGame && !explicit ? (
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={fork}>
            为当前游戏保存配置（脱离默认）
          </ButtonItem>
        </PanelSectionRow>
      ) : null}

      <PanelSectionRow>
        <ButtonItem
          layout="below"
          disabled={target === "default"}
          onClick={() => {
            if (target === "default") return;
            deleteGameConfig(Number(target))
              .then(() => {
                const wasRunGame = !!runKey && target === runKey;
                pick("default");
                if (wasRunGame) setExplicit(false);
                loadConfigs();
                onChanged();
              })
              .catch((e: any) => setErr(String(e?.message || e)));
          }}
        >
          {target === "default" ? "默认配置不可删除" : `删除「${selName}」的配置`}
        </ButtonItem>
      </PanelSectionRow>

      {err ? <Hint color={RED}>{err}</Hint> : null}
    </PanelSection>
  );
}

/* -------------------------------------------------------------------- 依赖 */

function DepsSection() {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  /* 安装是慢操作又可能被版本下限拦下来，结果必须留在面板上，不能只丢进后端日志 */
  const [instLog, setInstLog] = useState<string[]>([]);
  const [instErr, setInstErr] = useState<string | null>(null);

  const refresh = () =>
    getStatus()
      .then(setStatus)
      .catch(() => {});

  useEffect(() => {
    refresh();
  }, []);

  const install = async () => {
    setBusy(true);
    setInstErr(null);
    setInstLog([]);
    try {
      const r = await installLsfg();
      setInstLog(r?.log || []);
      if (!r?.ok) setInstErr(r?.error || "未知错误（详情见插件日志）");
    } catch (e: any) {
      setInstErr(String(e?.message || e));
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  const chip = (name: string, comp?: Comp) => {
    const ok = !!comp?.found;
    // 推断出来的版本不给绿勾待遇：显示成琥珀色 + 「（推断）」，免得把推测当确认
    const inferred = ok && comp?.version_source === "inferred";
    return (
      <span key={name} style={{ marginRight: 10, color: ok ? (inferred ? AMBER : GREEN) : RED }}>
        {name}
        {ok && comp?.version ? (
          <span style={{ color: DIM }}> {String(comp.version).replace("Steam build ", "b")}</span>
        ) : null}
        {inferred ? <span style={{ color: DIM }}>（推断）</span> : null}
        {ok && !comp?.version ? <span style={{ color: DIM }}> 版本未知</span> : null}
        {ok ? " ✓" : " ✗"}
      </span>
    );
  };

  return (
    <PanelSection title="依赖">
      <PanelSectionRow>
        <Field childrenLayout="below">
          <div style={{ fontSize: "0.8em" }}>
            {status?.ok ? (
              <>
                {chip("小黄鸭", status.lossless)}
                {chip("层", status.layer)}
                {chip("UI", status.ui)}
              </>
            ) : (
              <span style={{ color: DIM }}>检测中…</span>
            )}
          </div>
          {status?.hints && status.hints.length > 0 ? (
            <div style={{ fontSize: "0.7em", color: AMBER, marginTop: 4 }}>· {status.hints[0]}</div>
          ) : null}
        </Field>
      </PanelSectionRow>

      <PanelSectionRow>
        <ButtonItem layout="below" onClick={install} disabled={busy}>
          {busy ? "安装中…" : "安装 / 修复 lsfg-vk"}
        </ButtonItem>
      </PanelSectionRow>

      {instErr || instLog.length > 0 ? (
        <PanelSectionRow>
          <Field childrenLayout="below">
            <div
              style={{
                fontSize: "0.7em",
                lineHeight: 1.35,
                maxHeight: 170,
                overflowY: "auto",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                color: instErr ? RED : DIM,
              }}
            >
              {instErr ? `安装失败：${instErr}\n` : null}
              {instLog.join("\n")}
            </div>
          </Field>
        </PanelSectionRow>
      ) : null}

      <PanelSectionRow>
        <ButtonItem layout="below" onClick={refresh} disabled={busy}>
          刷新
        </ButtonItem>
      </PanelSectionRow>
    </PanelSection>
  );
}

/* --------------------------------------------------------------------- HUD */

/* 手动拉起 HUD：改写插件自己的 mangohud.conf，MangoHud 热载生效，不用重进游戏 */
function HudSection() {
  const running = (Router as any).MainRunningApp as { appid?: number } | null;
  const appid = running?.appid;

  const [added, setAdded] = useState(false);
  const [hud, setHudState] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setAdded(false);
    if (!appid) return;
    getLauncher()
      .then((r) => {
        const tk: string | null = r?.ok ? r.token || null : null;
        if (!tk) return;
        const apps = steamApps();
        if (typeof apps?.RegisterForAppDetails !== "function") return;
        apps.RegisterForAppDetails(appid, (d: any) => {
          const sc = typeof d?.strShortcutExe === "string";
          const v = sc ? d?.strShortcutLaunchOptions : d?.strLaunchOptions;
          if (typeof v === "string") setAdded(hasToken(v, tk));
        });
      })
      .catch(() => {});
    getGameConfig(appid)
      .then((r) => {
        if (r?.ok) setHudState(!!r.hud);
      })
      .catch(() => {});
  }, [appid]);

  if (!appid) return null;

  return (
    <PanelSection>
      <PanelSectionRow>
        <ButtonItem
          layout="below"
          disabled={!added}
          onClick={() => {
            const next = !hud;
            setHudState(next);
            setHud(next)
              .then((r) => {
                if (r?.ok) setHudState(!!r.visible);
                else setErr(r?.error || "HUD 切换失败");
              })
              .catch((e: any) => setErr(String(e?.message || e)));
          }}
        >
          {hud ? "收起 HUD" : "拉起 HUD"}
        </ButtonItem>
      </PanelSectionRow>
      {err ? <Hint color={RED}>{err}</Hint> : null}
    </PanelSection>
  );
}

function Root() {
  const [, setRev] = useState(0);
  const bump = () => setRev((v) => v + 1);
  return (
    <>
      <EditSection onChanged={bump} />
      <DepsSection />
      <HudSection />
    </>
  );
}

// Decky 入口是 definePlugin 返回的描述对象（title / content / icon / onDismount），与 AreUOK、CheatDeck 一致
export default definePlugin((_serverApi: any) => ({
  title: <div className={staticClasses.Title}>LTFG-VK</div>,
  content: <Root />,
  icon: <div style={{ fontSize: "18px", lineHeight: 1 }}>⚡</div>,
  onDismount() {},
}));
