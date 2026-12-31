import { computed, reactive, ref, watch } from 'vue';
import type {
  AccEvent,
  AppSettings,
  AudioState,
  AuthStatus,
  BackupManifest,
  Capabilities,
  ConnectionSnapshot,
  ConnectionStatus,
  DeviceInfo,
  GlobalViewer,
  MetricsSample,
  NewYearPartyStatus,
  NowPlayingStatus,
  PublicSettings,
  RepoInsights,
  ThemeMode,
  TimerState,
  WsMessage,
} from '@shared/types';
import { api, errorMessage } from './api';
import { clientId } from './clientId';
import { nick } from './nick';

export type ToastKind = 'ok' | 'error' | 'info';

export interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

export const store = reactive({
  booted: false,
  authLoading: true,
  auth: { required: false, authenticated: false, lanEnabled: true } as AuthStatus,
  authError: '',
  settings: null as PublicSettings | null,
  status: { state: 'disconnected', transport: null } as ConnectionStatus,
  info: null as DeviceInfo | null,
  capabilities: null as Capabilities | null,
  warnings: [] as string[],
  metrics: [] as MetricsSample[],
  lastSample: null as MetricsSample | null,
  events: [] as AccEvent[],
  eventModules: [] as string[],
  eventTotal: 0,
  backups: [] as BackupManifest[],
  backupsLoaded: false,
  insights: null as RepoInsights | null,
  presence: { online: null as number | null, viewers: null as number | null, windowSec: 600 },
  viewersList: [] as Array<{ nick: string | null; address: string }>,
  globalViewersList: [] as GlobalViewer[],
  wsState: 'offline' as 'offline' | 'connecting' | 'online',
  nowPlaying: null as NowPlayingStatus | null,
  timers: null as TimerState | null,
  newYearParty: null as NewYearPartyStatus | null,
  /** Сдвиг часов backend относительно браузера: startsAt/endsAt живут по часам backend. */
  newYearPartyOffsetMs: 0,
  theme: 'light' as 'light' | 'dark',
  themeMode: 'system' as ThemeMode,
  toasts: [] as ToastItem[],
  updatingSettings: false,
  audio: {
    state: null as AudioState | null,
    loading: false,
    busy: false,
    known: false,
  },
});

export const isConnected = computed(() => store.status.state === 'connected');

/** Текущее время по часам backend — по нему синхронизируется окно новогодней вечеринки. */
export function serverNowMs(): number {
  return Date.now() + store.newYearPartyOffsetMs;
}

function applyNewYearParty(status: NewYearPartyStatus | null): void {
  if (!status || typeof status !== 'object') {
    store.newYearParty = null;
    return;
  }
  if (typeof status.now === 'number' && Number.isFinite(status.now)) {
    store.newYearPartyOffsetMs = status.now - Date.now();
  }
  store.newYearParty = status;
}
/**
 * The column interrupts its own SSH transport every few minutes and the ladder rebuilds it in
 * seconds. That window is not «no station»: a panel that blanks itself into «устройство не
 * подключено» every few minutes is what made people believe the connection was broken. Once the
 * column has answered in this session, the screens keep what they already learned.
 */
export const everConnected = ref(false);
export const deviceName = computed(() => store.info?.modelGuess || 'Яндекс Станция');

let toastSeq = 0;
let socket: WebSocket | null = null;
let reconnectTimer: number | null = null;
let pollTimer: number | null = null;
let audioTimer: number | null = null;
let initStarted = false;
let unauthorizedHandlerAttached = false;
let snapshotInFlight = false;
let systemThemeBound = false;
let wsFailures = 0;
let wakeBound = false;

const THEME_META: Record<'light' | 'dark', string> = {
  light: '#f4f5f7',
  dark: '#0b0c0e',
};

function resolveTheme(mode: ThemeMode): 'light' | 'dark' {
  if (mode !== 'system') return mode;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function applyTheme(mode: ThemeMode): void {
  const resolved = resolveTheme(mode);
  store.themeMode = mode;
  store.theme = resolved;
  document.documentElement.dataset.theme = resolved;
  try {
    localStorage.setItem('acc-theme', mode);
  } catch {
    // localStorage может быть недоступен
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_META[resolved]);
}

function bindSystemTheme(): void {
  if (systemThemeBound || typeof window === 'undefined') return;
  const query = window.matchMedia?.('(prefers-color-scheme: dark)');
  if (!query) return;
  systemThemeBound = true;
  const onChange = (): void => {
    if (store.themeMode === 'system') applyTheme('system');
  };
  if (query.addEventListener) query.addEventListener('change', onChange);
  else query.addListener(onChange);
}

function initTheme(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem('acc-theme');
  } catch {
    stored = null;
  }
  if (stored === 'dark' || stored === 'light' || stored === 'system') applyTheme(stored);
  else applyTheme('system');
  bindSystemTheme();
}

export function dismissToast(id: number): void {
  const index = store.toasts.findIndex((item) => item.id === id);
  if (index >= 0) store.toasts.splice(index, 1);
}

export function pushToast(kind: ToastKind, message: string, timeout = 6000): void {
  const id = ++toastSeq;
  store.toasts.push({ id, kind, message });
  if (store.toasts.length > 5) store.toasts.shift();
  window.setTimeout(() => dismissToast(id), timeout);
}

function resetDeviceState(): void {
  store.status = { state: 'disconnected', transport: null };
  store.info = null;
  store.capabilities = null;
  store.warnings = [];
  store.metrics = [];
  store.lastSample = null;
  store.audio.state = null;
  store.audio.known = false;
}

export function applySnapshot(snapshot: ConnectionSnapshot): void {
  const wasConnected = store.status.state === 'connected';
  store.status = snapshot.status;
  if (snapshot.status.state === 'connected') everConnected.value = true;
  store.info = snapshot.info;
  store.capabilities = snapshot.capabilities;
  store.warnings = snapshot.warnings ?? [];
  store.lastSample = snapshot.lastSample ?? null;
  if (Array.isArray(snapshot.metrics) && snapshot.metrics.length) {
    store.metrics = snapshot.metrics.slice(-360);
  } else if (!snapshot.metrics?.length && snapshot.status.state !== 'connected') {
    store.metrics = [];
  }
  if (snapshot.status.state === 'connected' && !wasConnected && !store.audio.state) {
    void refreshAudio().catch(() => undefined);
  }
  if (snapshot.status.state === 'disconnected' || snapshot.status.state === 'error') {
    store.audio.state = null;
    store.audio.known = false;
  }
}

export async function loadSnapshot(): Promise<ConnectionSnapshot> {
  if (snapshotInFlight) {
    return api.get<ConnectionSnapshot>('/device');
  }
  snapshotInFlight = true;
  try {
    const snapshot = await api.get<ConnectionSnapshot>('/device');
    applySnapshot(snapshot);
    return snapshot;
  } finally {
    snapshotInFlight = false;
  }
}

export async function refreshSettings(): Promise<PublicSettings | null> {
  const settings = await api.get<PublicSettings>('/settings');
  store.settings = settings;
  applyTheme(settings.theme);
  return settings;
}

export async function updateSettings(patch: Partial<AppSettings>): Promise<PublicSettings> {
  store.updatingSettings = true;
  try {
    const settings = await api.patch<PublicSettings>('/settings', patch);
    store.settings = settings;
    if (patch.theme) applyTheme(settings.theme);
    return settings;
  } finally {
    store.updatingSettings = false;
  }
}

export async function toggleTheme(): Promise<void> {
  const next = store.theme === 'light' ? 'dark' : 'light';
  applyTheme(next);
  try {
    await updateSettings({ theme: next });
  } catch (error) {
    pushToast('error', errorMessage(error));
  }
}

export async function setThemeMode(mode: ThemeMode): Promise<void> {
  applyTheme(mode);
  try {
    await updateSettings({ theme: mode });
  } catch (error) {
    pushToast('error', errorMessage(error));
  }
}

export async function refreshEvents(): Promise<void> {
  const result = await api.get<{
    events: AccEvent[];
    modules: string[];
    total: number;
  }>('/events?limit=300');
  store.events = result.events;
  store.eventModules = result.modules;
  store.eventTotal = result.total;
}

export async function refreshBackups(): Promise<void> {
  const result = await api.get<{
    backups: BackupManifest[];
    counts: Record<string, number>;
  }>('/backups');
  store.backups = result.backups;
  store.backupsLoaded = true;
}

/**
 * The endpoint answers only for the machine that runs the repository and returns a plain 404 to
 * every other panel, so a failure here is the normal case and stays silent.
 */
export async function loadInsights(force = false): Promise<void> {
  try {
    const value = await api.get<RepoInsights>(`/insights${force ? '?force=1' : ''}`, 20_000);
    store.insights = value;
    // Pressing «обновить» and getting the same old numbers looked like a broken button. Say why.
    if (force && value.refreshError) pushToast('info', value.refreshError, 9000);
    else if (force) pushToast('ok', 'Цифры с GitHub обновлены');
  } catch {
    // A rate-limited refresh keeps the previous numbers: their «обновлено» timestamp says how old
    // they are, and a failed poll must not empty the strip.
  }
}

export async function loadPresence(): Promise<void> {
  try {
    store.presence = await api.get<{ online: number | null; viewers: number | null; windowSec: number }>(
      '/insights/presence',
      15_000,
    );
  } catch {
    store.presence = { online: null, viewers: null, windowSec: 600 };
  }
}

export async function refreshMetrics(): Promise<void> {
  const result = await api.get<{
    history: MetricsSample[];
    last: MetricsSample | null;
    error: string | null;
  }>('/system/metrics');
  if (result.history.length) store.metrics = result.history.slice(-360);
  if (result.last) store.lastSample = result.last;
}

/**
 * ALSA `Master` is also what Alice changes with her voice, so the panel re-reads it instead of
 * trusting the last value it wrote.
 */
export async function refreshTimers(): Promise<TimerState | null> {
  try {
    const state = await api.get<TimerState>('/timers');
    store.timers = state;
    return state;
  } catch {
    return null;
  }
}

export async function refreshNewYearParty(): Promise<NewYearPartyStatus | null> {
  try {
    const response = await api.get<{ party?: NewYearPartyStatus }>('/new-year', 10_000);
    const party = response.party ?? null;
    applyNewYearParty(party);
    return party;
  } catch {
    return null;
  }
}

export async function refreshAudio(): Promise<void> {
  // A snapshot landing mid-adjustment would answer later with the older volume and yank the
  // slider back; while the user is setting it, the poll keeps out of the way.
  if (!isConnected.value || store.audio.loading || store.audio.busy) return;
  store.audio.loading = true;
  try {
    const state = await api.get<AudioState>('/audio', 12_000);
    store.audio.state = state;
    store.audio.known = state.volumePct != null;
  } catch {
    store.audio.state = null;
    store.audio.known = false;
  } finally {
    store.audio.loading = false;
  }
}

export async function setVolume(percent: number): Promise<void> {
  store.audio.busy = true;
  try {
    store.audio.state = await api.post<AudioState>('/audio/volume', { percent });
    store.audio.known = true;
  } finally {
    store.audio.busy = false;
  }
}

export async function setMuted(muted: boolean): Promise<void> {
  store.audio.busy = true;
  try {
    store.audio.state = await api.post<AudioState>('/audio/mute', { muted });
    store.audio.known = true;
  } finally {
    store.audio.busy = false;
  }
}

export const volumePct = computed(() => store.audio.state?.volumePct ?? null);
export const volumeMuted = computed(() => store.audio.state?.muted ?? false);

export async function refreshProbe(): Promise<void> {  const result = await api.post<{
    info: DeviceInfo | null;
    capabilities: Capabilities | null;
    warnings: string[];
  }>('/system/refresh');
  store.info = result.info;
  store.capabilities = result.capabilities;
  store.warnings = result.warnings;
  await loadSnapshot().catch(() => undefined);
}

export async function reconnectDevice(): Promise<void> {
  const snapshot = await api.post<ConnectionSnapshot>('/connection/reconnect');
  applySnapshot(snapshot);
  pushToast('ok', 'Соединение с колонкой восстановлено');
}

export async function disconnectDevice(): Promise<void> {
  const snapshot = await api.post<ConnectionSnapshot>('/connection/disconnect');
  applySnapshot(snapshot);
  pushToast('info', 'Подключение закрыто');
}

function handleWsMessage(raw: string): void {
  let message: WsMessage;
  try {
    message = JSON.parse(raw) as WsMessage;
  } catch {
    return;
  }
  switch (message.type) {
    case 'hello': {
      applySnapshot(message.data as ConnectionSnapshot);
      break;
    }
    case 'metrics': {
      const sample = message.data as MetricsSample;
      if (!sample || typeof sample.ts !== 'number') return;
      store.lastSample = sample;
      store.metrics.push(sample);
      if (store.metrics.length > 360) store.metrics.splice(0, store.metrics.length - 360);
      break;
    }
    case 'connection': {
      const status = message.data as ConnectionStatus;
      const wasConnected = store.status.state === 'connected';
      store.status = status;
      if (status.state === 'connected' && (!wasConnected || !store.info)) {
        void loadSnapshot().catch(() => undefined);
        void refreshAudio().catch(() => undefined);
      }
      if (status.state !== 'connected') {
        store.audio.state = null;
        store.audio.known = false;
      }
      break;
    }
    case 'capabilities': {
      const payload = message.data as {
        info: DeviceInfo | null;
        capabilities: Capabilities | null;
        warnings: string[];
      };
      store.info = payload.info;
      store.capabilities = payload.capabilities;
      store.warnings = payload.warnings ?? [];
      break;
    }
    case 'now-playing': {
      store.nowPlaying = message.data as NowPlayingStatus | null;
      break;
    }
    case 'timers': {
      store.timers = message.data as TimerState;
      break;
    }
    case 'new-year-party': {
      applyNewYearParty(message.data as NewYearPartyStatus | null);
      break;
    }
    case 'reminder': {
      const fired = message.data as { text?: string; ok?: boolean; error?: string };
      if (fired?.ok) pushToast('ok', `Напоминание отправлено Алисе: «${(fired.text ?? '').slice(0, 80)}»`);
      else pushToast('error', fired?.error || 'Напоминание не удалось отправить');
      break;
    }
    case 'sleep-done': {
      const done = message.data as { label?: string; ok?: boolean; error?: string };
      if (done?.ok) pushToast('info', 'Таймер сна сработал — воспроизведение на паузе');
      else pushToast('error', done?.error || 'Таймер сна сработал, но пауза не прошла');
      break;
    }
    case 'viewers': {
      const payload = message.data as {
        viewers?: number;
        viewersList?: Array<{ nick: string | null; address: string }>;
        globalViewers?: GlobalViewer[];
      };
      if (Array.isArray(payload?.viewersList)) store.viewersList = payload.viewersList;
      if (Array.isArray(payload?.globalViewers)) store.globalViewersList = payload.globalViewers;
      if (typeof payload?.viewers === 'number') store.presence.viewers = payload.viewers;
      break;
    }
    case 'event': {
      const event = message.data as AccEvent;
      if (!event?.id) return;
      store.events.unshift(event);
      if (store.events.length > 400) store.events.length = 400;
      store.eventTotal += 1;
      if (event.module === 'automation' && event.operation === 'notify' && event.result === 'ok') {
        pushToast('info', event.message);
      }
      break;
    }
    default:
      break;
  }
}

export function connectWs(): void {
  if (!store.auth.authenticated) return;
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (reconnectTimer) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  store.wsState = 'connecting';
  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const params = new URLSearchParams();
  if (nick.value) params.set('nick', nick.value);
  params.set('client', clientId);
  const query = params.toString();
  const next = new WebSocket(`${protocol}://${window.location.host}/ws${query ? `?${query}` : ''}`);
  socket = next;
  next.addEventListener('open', () => {
    store.wsState = 'online';
    wsFailures = 0;
  });
  next.addEventListener('message', (event) => {
    if (typeof event.data === 'string') handleWsMessage(event.data);
  });
  next.addEventListener('close', () => {
    if (socket === next) socket = null;
    store.wsState = 'offline';
    if (store.auth.authenticated && store.booted) {
      // A fixed 4-second retry hammered the backend every time the laptop slept or the
      // phone hotspot dropped; back off to 30 seconds and recover instantly when the tab
      // becomes visible again.
      const delay = Math.min(30_000, 1000 * 2 ** wsFailures) + Math.random() * 400;
      wsFailures += 1;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null;
        connectWs();
      }, delay);
    }
  });
  next.addEventListener('error', () => {
    next.close();
  });
}

function bindWakeRecovery(): void {
  if (wakeBound || typeof document === 'undefined') return;
  wakeBound = true;
  const revive = (): void => {
    if (document.visibilityState !== 'visible') return;
    wsFailures = 0;
    connectWs();
    void loadSnapshot().catch(() => undefined);
    void refreshAudio().catch(() => undefined);
    void refreshNewYearParty().catch(() => undefined);
  };
  document.addEventListener('visibilitychange', revive);
  window.addEventListener('online', revive);
  window.addEventListener('focus', () => {
    if (store.wsState === 'online') return;
    revive();
  });
}

// Ник спрашивается перед входом; если сокет успел открыться до ответа — переподключаемся,
// чтобы сервер сразу увидел, кто именно сидит в панели.
watch(nick, (value, previous) => {
  if (!value || value === previous) return;
  if (!store.auth.authenticated || !store.booted) return;
  if (reconnectTimer) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socket) {
    const current = socket;
    socket = null;
    current.close();
  }
  connectWs();
});

function stopWs(): void {
  if (reconnectTimer) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socket) {
    const current = socket;
    socket = null;
    current.close();
  }
  store.wsState = 'offline';
}

export async function bootstrapApp(): Promise<void> {
  await Promise.allSettled([
    refreshSettings(),
    loadSnapshot(),
    refreshEvents(),
    refreshBackups(),
    refreshAudio(),
    refreshTimers(),
    refreshNewYearParty(),
  ]);
  connectWs();
}

async function handleUnauthorized(): Promise<void> {
  if (!store.auth.authenticated) return;
  store.auth = { ...store.auth, authenticated: false };
  stopWs();
  resetDeviceState();
  pushToast('error', 'Сессия истекла. Войдите заново с токеном доступа.');
}

function startPolling(): void {
  if (pollTimer) return;
  pollTimer = window.setInterval(() => {
    if (!store.auth.authenticated) return;
    if (store.wsState === 'online') return;
    connectWs();
    void loadSnapshot().catch(() => undefined);
    void refreshMetrics().catch(() => undefined);
  }, 25_000);
}

/**
 * Volume is the one control Alice moves herself, so it is re-read on its own cadence — the metrics
 * socket does not carry it, and the panel must never show a number the station has left behind.
 */
function startAudioPolling(): void {
  if (audioTimer) return;
  audioTimer = window.setInterval(() => {
    if (!store.auth.authenticated || !isConnected.value) return;
    if (document.visibilityState !== 'visible') return;
    if (store.audio.busy) return;
    void refreshAudio().catch(() => undefined);
  }, 20_000);
}

export async function initStore(): Promise<void> {
  if (initStarted) return;
  initStarted = true;
  initTheme();
  bindWakeRecovery();
  if (!unauthorizedHandlerAttached) {
    unauthorizedHandlerAttached = true;
    window.addEventListener('acc:unauthorized', () => void handleUnauthorized());
  }
  try {
    // A phone opened from the shared link arrives with `?token=…`. Making someone type a 32-character
    // token on a touchscreen is the whole reason «открыть с телефона» felt broken, so the link is
    // allowed to sign in — and then it removes itself from the address bar and the browser history.
    const handed = new URLSearchParams(window.location.search).get('token');
    if (handed) {
      try {
        await login(handed);
      } catch {
        // A wrong or expired token simply lands on the normal login screen, as before.
      }
      window.history.replaceState({}, '', window.location.pathname);
    }
    const auth = await api.get<AuthStatus>('/auth/status');
    store.auth = auth;
    if (auth.authenticated) await bootstrapApp();
  } catch (error) {
    store.authError = errorMessage(error);
  } finally {
    store.authLoading = false;
    store.booted = true;
  }
  startPolling();
  startAudioPolling();
}

export async function login(token: string): Promise<void> {
  const auth = await api.post<AuthStatus>('/auth/login', { token });
  store.auth = auth;
  store.authError = '';
  await bootstrapApp();
}

export async function retryAuth(): Promise<void> {
  store.authLoading = true;
  try {
    const auth = await api.get<AuthStatus>('/auth/status');
    store.auth = auth;
    if (auth.authenticated) await bootstrapApp();
    store.authError = '';
  } catch (error) {
    store.authError = errorMessage(error);
  } finally {
    store.authLoading = false;
    store.booted = true;
  }
}

export async function logout(): Promise<void> {
  try {
    await api.post('/auth/logout');
  } catch {
    // локальная сессия всё равно сбрасывается
  }
  stopWs();
  resetDeviceState();
  store.settings = null;
  store.backups = [];
  store.events = [];
  store.viewersList = [];
  store.globalViewersList = [];
  store.timers = null;
  store.newYearParty = null;
  store.nowPlaying = null;
  store.auth = { ...store.auth, authenticated: false };
  pushToast('info', 'Вы вышли из панели');
}

export function lanTokenNeeded(): boolean {
  return store.auth.lanEnabled;
}
