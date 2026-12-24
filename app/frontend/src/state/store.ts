// 全局状态：Zustand。
//
// 迁移前这里是一个手写的 pub/sub（`store.subscribe(fn)` + 每个视图自己 diff DOM）。
// 换掉它的理由不是「框架更时髦」，而是那套写法已经稳定地生产出一类 bug：
// **派生值在多处各算一遍**。设置页存了一个偏好、主面板按另一处判据渲染，界面显示
// 的东西和 daemon 实际执行的东西可以长期不一致而没人发现（真实案例：一个存了却
// 什么也没驱动的设置开关）。
//
// 换成 Zustand 后的规矩，只有两条，但必须守住：
//   1. **原始状态只存在这一个 store 里**（daemon 回包 + 少量本地偏好）。
//   2. **任何派生值都写成纯函数选择器**（见 state/mode.ts），组件通过
//      `useStore(选择器)` 读，绝不在组件里就地再算一遍。
//   于是「渲染用的判据」和「写回 daemon 用的判据」在物理上是同一行代码。
//
// React 的协调取代了逐视图手写 diff：不再有 `if (key !== gridKey) 重建整块` 这种
// 缓存键，也不再有「忘了同步某个字段」的可能。

import { create } from 'zustand';
import { isReselection, navMotion, navigateWithTransition } from '../lib/viewTransition';
import { useStoreWithEqualityFn } from 'zustand/traditional';
import type {
  AirPlaySessionInfo, DaemonInfo, DaemonSettings, DiscoverResult, PeerState, SessionInfo,
} from '../ipc/types';
import type { EndpointSource } from '../ipc/endpoint';
import type { PermissionState } from './permissions';
// 运行时导入。反向那条（mode.ts → store.ts）是 `import type`，编译后被抹掉，
// 所以两者之间没有运行时环。
import { parseMode } from './mode';
import type { AppMode } from './mode';
import { readLatency, readQuality } from '../lib/metrics';
import { capResults, discoverKey } from '../lib/discovery';
import { sanitizeDaemonSettings } from '../lib/airplay';
import { loadSharePrefs, saveSharePrefs, sharePrefsChanged } from './sharePrefs';

const SETTINGS_KEY = 'audiohub.ui.settings';

export type ConnState = 'connecting' | 'starting' | 'online' | 'offline';
export type RunMode = 'tauri' | 'browser';
export type ViewName = 'peers' | 'detail' | 'share' | 'settings' | 'stats';

export interface ConnError {
  kind: string;
  message: string;
  detail?: string | null;
  actual?: number | string;
}

export interface LocalSettings {
  // plan §15：`latency` / `quality` 从这里走了。它们是**每对端 × 每方向**的
  // 选择（`PeerState.transport`），一台机器上有 N×4 个，缓存一份「全局值」
  // 只会在首帧画出一个谁都不对应的档。
  removeVirtual: boolean;
  /** plan §13：`consumerMode` 改名为 `mode`，取值多了 `share`。 */
  mode: AppMode;
}

export interface MetricHistory {
  loss: number[];
  jitter: number[];
  bitrate: number[];
  rung: number[];
  /** 系统链路延迟 ms（规格 §2.5）。S1 恒无数据 ⇒ 数组保持空，折线不画。 */
  latency: number[];
  /** 完整度 %（100 − 加权隐藏率）。同上。 */
  intact: number[];
}

export interface AddrSeen { addr: string; seenAt: number }

export interface PairingState { pin: string; ttlS: number; expiresAt: number }

export interface PermissionsSlice {
  probed: boolean;
  supported: boolean | null;
  list: PermissionState[];
  error: string | null;
  dismissed: boolean;
  skipped: boolean;
  busy: string | null;
}

export interface AppState {
  conn: ConnState;
  mode: RunMode;
  endpoint: { port: number; token: string } | null;
  endpointSource: EndpointSource | null;
  connError: ConnError | null;
  daemon: DaemonInfo | null;
  lastStatusAt: number;
  ipcRttMs: number | null;
  peers: PeerState[];
  sessions: SessionInfo[];
  airplaySessions: AirPlaySessionInfo[];
  /** null = 尚未探测；false = 旧服务没有 airplay.sessions.list。 */
  airplaySessionsSupported: boolean | null;
  history: Record<string, MetricHistory>;
  addrHistory: Record<string, AddrSeen[]>;
  pairing: PairingState | null;
  discover: { running: boolean; results: DiscoverResult[] };
  monitorPref: Record<string, boolean>;
  bridgePref: Record<string, string>;
  /** 模式 A「送对方扬声器」的共享来源（'sysaudio' | 'mic'），按对端记。 */
  spkSourcePref: Record<string, string>;
  /** 同上的系统音频捕获后端 id，'' / 'auto' = 交给 daemon 自动选。 */
  spkBackendPref: Record<string, string>;
  /**
   * 上一次 spk 会话开启失败的本地化说明。
   *
   * 存进 store 而不是只弹一条 toast：系统音频捕获在某台机器上不可用时，toast 三秒
   * 就没了，用户看到的只是一个自己弹回去的开关——那正是 plan §6 不许出现的「静默
   * 失败」。这条文字必须留在控件上，直到下一次开启成功或用户换了来源。
   */
  spkFault: Record<string, string>;
  permissions: PermissionsSlice;
  settings: LocalSettings;
  daemonSettings: DaemonSettings | null;
  settingsSupported: boolean | null;
  route: { view: ViewName; peerFp: string | null };
}

function loadSettings(): LocalSettings {
  // **这份只是缓存**（spec-ui §2）：设置的真身在 daemon 里（settings.get/set，
  // 落盘 <config>/settings.json）。留着它只为两件事：首帧还没拿到回包时不闪，
  // 以及 daemon 版本较旧、没有 settings.* 时仍有个本地值可显示。
  // 任何时候 daemon 的值都覆盖它——见 state/mode.ts 的 requestedMode/effectiveMode。
  // 默认与 daemon 的 `StoredSettings::default` 一致（plan §13：共享模式）。这只是
  // 首帧兜底，daemon 的回包一到就被覆盖。
  const dft: LocalSettings = { removeVirtual: false, mode: 'share' };
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      const got = JSON.parse(raw) as Partial<LocalSettings>;
      // 模式单独过一遍 parseMode：localStorage 里躺着的很可能是 §13 之前存的
      // `consumerMode`，或者一个这版认不出的字符串。展开赋值会把它原样塞进
      // `mode`，于是首帧按一个不存在的模式渲染。
      return { ...dft, ...got, mode: parseMode(got.mode) ?? dft.mode };
    }
  } catch { /* ignore */ }
  return dft;
}

const initial: AppState = {
  conn: 'connecting',
  mode: 'browser',
  endpoint: null,
  endpointSource: null,
  connError: null,
  daemon: null,
  lastStatusAt: 0,
  ipcRttMs: null,
  peers: [],
  sessions: [],
  airplaySessions: [],
  airplaySessionsSupported: null,
  history: {},
  addrHistory: {},
  pairing: null,
  discover: { running: false, results: [] },
  monitorPref: {},
  ...loadSharePrefs(),
  spkFault: {},
  // 系统权限。**全部只活在内存里**：授权门要在每次启动时重新探测，落盘任何
  // 「已看过」标记都会在用户撤销授权后把门永久藏起来。
  permissions: {
    probed: false, supported: null, list: [], error: null,
    dismissed: false, skipped: false, busy: null,
  },
  settings: loadSettings(),
  daemonSettings: null,
  settingsSupported: null,
  route: { view: 'peers', peerFp: null },
};

export const useStore = create<AppState>()(() => initial);

/** 命令式代码（连接层、事件回调）读当前状态用；组件一律用 useStore(选择器)。 */
export const getState = useStore.getState;
export const setState = useStore.setState;

// One subscription covers every way these maps change: a new choice, the
// rollback after a session that would not open, and pruning an unpaired peer.
useStore.subscribe((state, previous) => {
  if (sharePrefsChanged(state, previous)) saveSharePrefs(state);
});

// ---------------------------------------------------------------- 动作

function push60(arr: number[], v: number): number[] {
  const out = arr.length >= 60 ? arr.slice(arr.length - 59) : arr.slice();
  out.push(v);
  return out;
}

function num(v: unknown): number {
  return typeof v === 'number' && isFinite(v) ? v : 0;
}

/**
 * 只在真的有读数时才追加一点。延迟 / 完整度**不能**像丢包率那样把缺失记成 0：
 * 0 ms 延迟是一个具体且极好的读数，而「读不到」是没有读数——两者画在同一条折线上
 * 无法分辨（规格 §3.3 的红线：绝不用 0 填补缺失分项）。缺失时序列原地不动。
 */
function pushMaybe(arr: number[], v: number | undefined): number[] {
  return typeof v === 'number' && isFinite(v) ? push60(arr, v) : arr;
}

function persist(settings: LocalSettings): void {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
}

export const actions = {
  setPeers(list: PeerState[] | unknown): void {
    const authoritative = Array.isArray(list);
    const peers = (authoritative ? list : []) as PeerState[];
    setState((s) => {
      // 按指纹存的旁路状态跟着对端一起消失。不清就是无限增长，而且同一指纹重新
      // 配对时，上一次的桥接目标/监听开关会悄悄套回去。只在拿到权威列表（真的是
      // 一个数组）时修剪：peers.list 回来一坨垃圾不该顺手把用户偏好抹掉。
      let { monitorPref, bridgePref, spkSourcePref, spkBackendPref, spkFault, addrHistory } = s;
      if (authoritative) {
        const alive = new Set(peers.map((p) => p && p.fingerprint).filter(Boolean));
        const prune = <T,>(map: Record<string, T>): Record<string, T> => {
          const keys = Object.keys(map);
          if (keys.every((k) => alive.has(k))) return map;
          const out: Record<string, T> = {};
          for (const k of keys) if (alive.has(k)) out[k] = map[k];
          return out;
        };
        monitorPref = prune(monitorPref);
        bridgePref = prune(bridgePref);
        spkSourcePref = prune(spkSourcePref);
        spkBackendPref = prune(spkBackendPref);
        spkFault = prune(spkFault);
        addrHistory = prune(addrHistory);
      }
      const nextAddr: Record<string, AddrSeen[]> = { ...addrHistory };
      for (const p of peers) {
        if (!p || !p.fingerprint || !p.last_addr) continue;
        const arr = nextAddr[p.fingerprint] ? nextAddr[p.fingerprint].slice() : [];
        const i = arr.findIndex((e) => e.addr === p.last_addr);
        if (i >= 0) arr[i] = { ...arr[i], seenAt: Date.now() };
        else arr.push({ addr: p.last_addr, seenAt: Date.now() });
        nextAddr[p.fingerprint] = arr;
      }
      return {
        peers, monitorPref, bridgePref,
        spkSourcePref, spkBackendPref, spkFault,
        addrHistory: nextAddr,
      };
    });
  },

  upsertSession(info: SessionInfo | null | undefined): void {
    if (!info || info.id == null) return;
    setState((s) => {
      const i = s.sessions.findIndex((x) => x.id === info.id);
      const sessions = s.sessions.slice();
      if (i >= 0) sessions[i] = info;
      else sessions.push(info);
      return { sessions };
    });
  },

  removeSession(id: number): void {
    setState((s) => {
      const history = { ...s.history };
      delete history[String(id)];
      return { sessions: s.sessions.filter((x) => x.id !== id), history };
    });
  },

  /** "stats" 事件（Vec<SessionInfo>，1s 一帧）→ 会话全量替换 + 各指标推 1 点。 */
  pushStats(list: SessionInfo[] | unknown): void {
    setState((s) => {
      const sessions = (Array.isArray(list) ? list : []) as SessionInfo[];
      const history: Record<string, MetricHistory> = {};
      for (const info of sessions) {
        const key = String(info.id);
        const prev = s.history[key]
          || { loss: [], jitter: [], bitrate: [], rung: [], latency: [], intact: [] };
        const st = info.stats || {};
        const q = readQuality(info);
        const conceal = q && typeof q.concealPct === 'number' ? q.concealPct : undefined;
        history[key] = {
          loss: push60(prev.loss, num(st.loss_pct)),
          jitter: push60(prev.jitter, num(st.jitter_ms)),
          // `pushMaybe`，不是 `push60(num(...))`：`bitrate_kbps` 现在是滑动窗口，
          // 窗口不够长时是 `null`（「还没测出来」）。用 `num()` 会把它记成 0，
          // 于是折线上「刚开流」与「一个字节都没在流」画成同一条——正是
          // `pushMaybe` 那段注释里的红线。
          bitrate: pushMaybe(prev.bitrate, st.bitrate_kbps ?? undefined),
          rung: push60(prev.rung, num(st.rung)),
          latency: pushMaybe(prev.latency, readLatency(info)?.totalMs),
          intact: pushMaybe(prev.intact, conceal == null ? undefined : 100 - conceal),
        };
      }
      return { sessions, history };
    });
  },

  setAirPlaySessions(list: AirPlaySessionInfo[] | unknown): void {
    if (!Array.isArray(list)) return;
    const airplaySessions = list.filter((entry) =>
      !!entry && typeof entry === 'object') as AirPlaySessionInfo[];
    setState({ airplaySessions, airplaySessionsSupported: true });
  },

  setAirPlaySessionsUnsupported(): void {
    setState({ airplaySessions: [], airplaySessionsSupported: false });
  },

  setPermissions(list: PermissionState[]): void {
    setState((s) => ({
      permissions: {
        ...s.permissions,
        list: Array.isArray(list) ? list : [],
        probed: true,
        supported: true,
        error: null,
      },
    }));
  },

  // 查不到 ≠ 没授权。探测失败只记下来，列表保持原样（可能是上一轮拿到的权威结果），
  // 由 gateNeeded 决定是否还要挡人——绝不能因为一次 RPC 超时就把用户关在门外。
  setPermissionsError(message: string | null, supported: boolean | null): void {
    setState((s) => ({
      permissions: {
        ...s.permissions,
        error: message ? String(message) : null,
        supported: supported === false ? false : s.permissions.supported,
        list: supported === false ? [] : s.permissions.list,
        probed: true,
      },
    }));
  },

  setPermissionBusy(id: string | null): void {
    setState((s) => ({ permissions: { ...s.permissions, busy: id || null } }));
  },

  dismissGate(skipped: boolean): void {
    setState((s) => ({ permissions: { ...s.permissions, dismissed: true, skipped: !!skipped } }));
  },

  // settings.get / settings.set 的回包。本地缓存跟着写一份，纯粹为了下次启动的首帧
  // ——绝不反过来覆盖 daemon。
  setDaemonSettings(d: DaemonSettings | null | undefined): void {
    const clean = sanitizeDaemonSettings(d);
    if (!clean) return;
    let saved: LocalSettings | null = null;
    setState((s) => {
      const settings = { ...s.settings };
      const m = parseMode(clean.mode);
      if (m) settings.mode = m;
      if (typeof clean.remove_virtual_on_disconnect === 'boolean') {
        settings.removeVirtual = clean.remove_virtual_on_disconnect;
      }
      saved = settings;
      return { daemonSettings: clean, settingsSupported: true, settings };
    });
    if (saved) persist(saved);
  },

  // 「查不到」≠「是 A」：只记下这版服务没有 settings.*，模式判定回落到本地缓存 +
  // 驱动状态（state/mode.ts），而不是把界面钉死在某个模式上。
  setSettingsUnsupported(): void {
    setState({ settingsSupported: false, daemonSettings: null });
  },

  /**
   * 换页。**唯一**的路由写入点，所以过渡动画也钉在这里而不是各个调用点。
   *
   * `App.tsx` 用 `key={view}` 渲染当前视图，于是 React 在路由变化的那一刻**同步**
   * 卸载旧树——实测 2026-08-15：t=11ms 时旧视图已经不在 DOM 里了。没有东西可以退场，
   * 这就是换页无论用什么曲线都读作硬切的原因。`navigateWithTransition` 让合成器留
   * 一份旧帧的**快照**（不是活着的组件树，那会让 1Hz 的指标继续重渲），新旧两帧的
   * 交叉过渡写在 styles.css 的 `html[data-vt="nav"]::view-transition-*` 里。
   *
   * 三条降级路径（不支持、减弱动态、已有过渡在跑）都直接 `apply()`，所以这里的
   * 语义与改动前逐字相同。
   */
  navigate(view: ViewName, peerFp: string | null = null): void {
    const route = getState().route;
    // Re-selecting the page you are already on is a refresh, not a navigation:
    // the state write stays (subscribers re-read, which is what the press is
    // asking for) but the transition is skipped. See `isReselection`.
    if (isReselection(route, { view, peerFp })) {
      setState({ route: { view, peerFp } });
      return;
    }
    // 方向来自两个视图**在导航胶囊上的相对位置**；进出详情走垂直轴（下钻=从底部
    // 浮上来）。在这里算而不是在 viewTransition 里读 store：那个模块刻意与状态层
    // 无关，它只认调用方给的符号。
    const motion = navMotion(route.view, view);
    navigateWithTransition(() => setState({ route: { view, peerFp } }), motion);
  },

  setMonitorPref(fp: string, want: boolean): void {
    setState((s) => ({ monitorPref: { ...s.monitorPref, [fp]: want } }));
  },

  setBridgePref(fp: string, value: string): void {
    setState((s) => ({ bridgePref: { ...s.bridgePref, [fp]: value } }));
  },

  setSpkSourcePref(fp: string, value: string): void {
    setState((s) => ({ spkSourcePref: { ...s.spkSourcePref, [fp]: value } }));
  },

  setSpkBackendPref(fp: string, value: string): void {
    setState((s) => ({ spkBackendPref: { ...s.spkBackendPref, [fp]: value } }));
  },

  /** reason 传 null = 清除（开启成功、或用户换了来源重试）。 */
  setSpkFault(fp: string, reason: string | null): void {
    setState((s) => {
      if (!reason) {
        if (!(fp in s.spkFault)) return {};
        const next = { ...s.spkFault };
        delete next[fp];
        return { spkFault: next };
      }
      return { spkFault: { ...s.spkFault, [fp]: reason } };
    });
  },

  setPairing(p: PairingState | null): void {
    setState({ pairing: p });
  },

  setDiscoverRunning(running: boolean): void {
    setState((s) => ({ discover: { ...s.discover, running } }));
  },

  mergeDiscover(list: DiscoverResult[] | unknown): void {
    if (!Array.isArray(list)) return;
    setState((s) => {
      const now = Date.now();
      const results = s.discover.results.slice();
      for (const d of list as DiscoverResult[]) {
        const k = discoverKey(d);
        const i = results.findIndex((x) => discoverKey(x) === k);
        const entry = { ...d, lastSeen: now };
        if (i >= 0) results[i] = entry;
        else results.push(entry);
      }
      // 先清过期、按 lastSeen 排序，**再**截断。原来这里是 `results.length = 50`，
      // 截的是插入序的尾部——缓存一满，此后每一台新发现的主机都被直接丢掉，
      // 而它恰恰是最该留下的那条。
      return { discover: { ...s.discover, results: capResults(results, now) } };
    });
  },

  /** 过期清理（lib/discovery 的两级年龄）。没有东西要清就不写 store。 */
  pruneDiscover(): void {
    const s = getState();
    const now = Date.now();
    const next = capResults(s.discover.results, now);
    if (next.length === s.discover.results.length) return;
    setState({ discover: { ...s.discover, results: next } });
  },
};

// ---------------------------------------------------------------- 测试快照

// 只读快照：IPC bearer token 绝不出现在快照里（任何页面脚本/扩展都能读到 window），
// 且按状态对象的引用缓存——1s 一帧的 stats 下深拷贝整个 store 太贵。
let snapCache: { src: AppState | null; snap: unknown } = { src: null, snap: null };

function snapshot(): unknown {
  const state = getState();
  if (snapCache.src === state) return snapCache.snap;
  const snap = JSON.parse(JSON.stringify(state)) as {
    endpoint?: { token?: string };
    daemonSettings?: Record<string, unknown>;
  };
  if (snap.endpoint && 'token' in snap.endpoint) snap.endpoint.token = '<redacted>';
  if (snap.daemonSettings) delete snap.daemonSettings.airplay_password;
  snapCache = { src: state, snap };
  return snap;
}

Object.defineProperty(window, '__AH_STATE__', {
  configurable: true,
  get: snapshot,
});

/**
 * 列表型选择器的浅比较版：`useStore(s => s.peers.map(...))` 每帧都会造出一个新数组，
 * 默认的 Object.is 比较会把它判成「变了」，于是 1Hz 的 stats 把整棵树重渲一遍。
 */
export function useShallow<T>(selector: (s: AppState) => T[]): T[] {
  return useStoreWithEqualityFn(useStore, selector, (a, b) =>
    a.length === b.length && a.every((x, i) => Object.is(x, b[i])));
}
