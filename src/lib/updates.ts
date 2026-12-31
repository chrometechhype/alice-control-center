import { reactive } from 'vue';
import type { UpdateInfo, UpdateInstallResult } from '@shared/types';
import { api, errorMessage } from './api';

export interface UpdateStateView extends UpdateInfo {
  state?: {
    phase: 'staging' | 'applying' | 'done' | 'failed';
    version: string;
    previousVersion: string;
    startedAt: number;
    message: string;
  } | null;
}

const DISMISS_KEY = 'acc-update-dismissed';

export const updateStore = reactive({
  info: null as UpdateStateView | null,
  loading: false,
  installing: false,
  restarting: false,
  error: '',
  progress: '',
});

let inFlight: Promise<void> | null = null;

export function releaseDateLabel(): string {
  const iso = updateStore.info?.publishedAt;
  if (!iso) return '';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('ru-RU');
}

function dismissedVersion(): string {
  try {
    return globalThis.localStorage?.getItem(DISMISS_KEY) ?? '';
  } catch {
    return '';
  }
}

export function isUpdateDismissed(): boolean {
  if (updateStore.info?.mandatory && updateStore.info.updateAvailable) return false;
  return Boolean(updateStore.info?.latestVersion && dismissedVersion() === updateStore.info.latestVersion);
}

export function dismissUpdate(): void {
  const version = updateStore.info?.latestVersion;
  if (!version) return;
  if (updateStore.info?.mandatory && updateStore.info.updateAvailable) return;
  try {
    globalThis.localStorage?.setItem(DISMISS_KEY, version);
  } catch {
    // приватный режим — просто скроем баннер до перезагрузки
  }
}

export async function loadUpdates(force = false): Promise<void> {
  if (inFlight || updateStore.loading) return inFlight ?? undefined;
  updateStore.loading = true;
  updateStore.error = '';
  inFlight = (async () => {
    try {
      const result = force
        ? await api.post<UpdateStateView>('/updates/check', { force: true }, 30_000)
        : await api.get<UpdateStateView>('/updates');
      updateStore.info = result;
      if (result.latestVersion && dismissedVersion() !== result.latestVersion) {
        globalThis.localStorage?.removeItem(DISMISS_KEY);
      }
    } catch (caught) {
      updateStore.error = errorMessage(caught);
    } finally {
      updateStore.loading = false;
      inFlight = null;
    }
  })();
  return inFlight;
}

async function healthVersion(): Promise<string | null> {
  try {
    const response = await fetch('/api/health', { credentials: 'same-origin', cache: 'no-store' });
    if (!response.ok) return null;
    const payload = (await response.json()) as { ok?: boolean; data?: { version?: string } };
    return payload.ok ? (payload.data?.version ?? null) : null;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface AndroidBridge {
  installApk?: (path: string) => string;
  canInstallApk?: () => boolean;
  openInstallSettings?: () => void;
}

function androidBridge(): AndroidBridge | null {
  const candidate = (globalThis as unknown as { AccAndroid?: AndroidBridge }).AccAndroid;
  return candidate ?? null;
}

/** The APK path was produced by the backend from its own app-files directory; the bridge only
 * resolves it through FileProvider and opens Android's package installer. */
function handToAndroidInstaller(path: string): { ok: boolean; permission?: boolean; message?: string } {
  const bridge = androidBridge();
  if (!bridge?.installApk) {
    return { ok: false, message: 'Системный установщик недоступен: откройте панель в приложении ACC.' };
  }
  try {
    const result = String(bridge.installApk(path) ?? '');
    if (result === 'ok') return { ok: true };
    if (result === 'permission') {
      bridge.openInstallSettings?.();
      return {
        ok: false,
        permission: true,
        message:
          'Android не разрешает установку из этого приложения. Включите «Установка неизвестных приложений» для ACC и повторите.',
      };
    }
    return { ok: false, message: result || 'Не удалось открыть установщик APK.' };
  } catch (caught) {
    return { ok: false, message: errorMessage(caught) };
  }
}

export async function installUpdate(): Promise<void> {
  const target = updateStore.info?.latestVersion;
  if (!target || updateStore.installing) return;
  updateStore.installing = true;
  updateStore.error = '';
  updateStore.progress = 'Скачиваем архив и проверяем SHA-256…';
  try {
    const result = await api.post<UpdateInstallResult>('/updates/install', { confirm: 'ОБНОВИТЬ' }, 360_000);
    updateStore.info = updateStore.info
      ? { ...updateStore.info, latestVersion: result.version }
      : updateStore.info;
    if (result.status === 'ready') {
      updateStore.installing = false;
      updateStore.progress = result.message;
      if (!result.path) throw new Error('Backend не сообщил путь к APK.');
      const opened = handToAndroidInstaller(result.path);
      if (!opened.ok) {
        updateStore.error = opened.message ?? 'Не удалось открыть установщик APK.';
        updateStore.progress = '';
        return;
      }
      updateStore.restarting = true;
      updateStore.progress =
        'APK проверен и передан Android. Подтвердите установку в системном окне — приложение перезапустится само.';
      return;
    }
    updateStore.installing = false;
    updateStore.restarting = true;
    updateStore.progress = 'Панель перезапускается. Это может занять до минуты…';
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await sleep(2000);
      const version = await healthVersion();
      if (version === target) {
        updateStore.progress = `Версия ${target} установлена. Обновляем страницу…`;
        await sleep(600);
        window.location.reload();
        return;
      }
    }
    throw new Error('Backend не вернулся после обновления. Запустите панель заново через start.bat.');
  } catch (caught) {
    updateStore.installing = false;
    updateStore.restarting = false;
    updateStore.progress = '';
    updateStore.error = errorMessage(caught);
  }
}
