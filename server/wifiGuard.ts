import fs from 'node:fs';
import path from 'node:path';
import type { WifiStatus } from '../shared/types.ts';
import { dataDir } from './config.ts';
import { connectionManager } from './connection.ts';
import { eventLog } from './events.ts';
import { shQuote } from './util.ts';
import {
  filterSuppressedDuplicates,
  findSuppressedDuplicateIds,
  normalizeBssid,
  parseWifiRead,
  wifiReadCommand,
  type WifiSuppression,
} from './wifi.ts';

/**
 * The station firmware (`maind --platformd` / wifi_capability) keeps re-adding a BSSID-pinned
 * network for the connected SSID on every scan, even after wpa_cli remove_network + save_config.
 * Its cloud config overwrites local switches within seconds, so the panel remembers the duplicate
 * the user deleted and removes it again whenever the daemon recreates it. The list lives beside
 * the other panel state in data/, never in the repo.
 */
export const WIFI_SUPPRESSIONS_FILE = path.join(dataDir, 'wifi-suppressed.json');
const GUARD_INTERVAL_MS = 30_000;
const CLEANUP_LOG_INTERVAL_MS = 5 * 60_000;

let timer: NodeJS.Timeout | null = null;
let cleaning: Promise<number[]> | null = null;
let lastCleanupLogAt = 0;

function safeInterface(value: string): string {
  return /^[a-z0-9_.-]{1,16}$/i.test(value) ? value : 'wlan0';
}

function suppressionKey(ssid: string, bssid: string): string {
  return `${ssid}\u0000${bssid}`;
}

export function loadWifiSuppressions(): WifiSuppression[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(WIFI_SUPPRESSIONS_FILE, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: WifiSuppression[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as { ssid?: unknown; bssid?: unknown };
      const ssid = typeof record.ssid === 'string' ? record.ssid : '';
      const bssid = normalizeBssid(typeof record.bssid === 'string' ? record.bssid : null);
      if (!ssid || !bssid) continue;
      const key = suppressionKey(ssid, bssid);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ssid, bssid });
    }
    return out;
  } catch {
    return [];
  }
}

function saveWifiSuppressions(list: WifiSuppression[]): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const temp = `${WIFI_SUPPRESSIONS_FILE}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(list, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, WIFI_SUPPRESSIONS_FILE);
}

/** Remembers a removed pinned duplicate; returns false when it was already known or not pinned. */
export function suppressWifiDuplicate(ssid: string, bssid: string | null | undefined): boolean {
  const normalized = normalizeBssid(bssid);
  if (!ssid || !normalized) return false;
  const list = loadWifiSuppressions();
  if (list.some((entry) => entry.ssid === ssid && entry.bssid === normalized)) return false;
  list.push({ ssid, bssid: normalized });
  saveWifiSuppressions(list);
  return true;
}

/** Drops remembered duplicates, for one SSID or the whole list (e.g. after forgetting the network). */
export function clearWifiSuppressions(ssid?: string): void {
  const list = loadWifiSuppressions();
  const next = ssid == null ? [] : list.filter((entry) => entry.ssid !== ssid);
  if (next.length === list.length) return;
  saveWifiSuppressions(next);
}

export function filterWifiStatus(status: WifiStatus): WifiStatus {
  const hidden = filterSuppressedDuplicates(status.networks, loadWifiSuppressions());
  return hidden.length === status.networks.length ? status : { ...status, networks: hidden };
}

export function statusHasSuppressedDuplicates(status: WifiStatus): boolean {
  return filterSuppressedDuplicates(status.networks, loadWifiSuppressions()).length < status.networks.length;
}

/**
 * Removes recreated suppressed duplicates through wpa_cli + save_config. Single-flight so a
 * status poll, a forget request and the background tick never remove the same id twice.
 */
export function cleanupSuppressedDuplicates(): Promise<number[]> {
  if (cleaning) return cleaning;
  if (!loadWifiSuppressions().length) return Promise.resolve([]);
  if (connectionManager.getStatus().state !== 'connected') return Promise.resolve([]);
  cleaning = (async () => {
    try {
      const removed = await connectionManager.stationRead(async (adapter) => {
        const suppressions = loadWifiSuppressions();
        if (!suppressions.length) return [];
        const result = await adapter.exec(wifiReadCommand(), { timeoutMs: 15_000, maxBytes: 160_000 });
        const parsed = parseWifiRead(result.stdout);
        const targets = findSuppressedDuplicateIds(parsed.liveNetworks, suppressions);
        if (!targets.length) return [];
        const name = shQuote(safeInterface(parsed.status.interface));
        const script = [
          ...targets.map((id) => `wpa_cli -i ${name} remove_network ${id} 2>&1`),
          `wpa_cli -i ${name} save_config 2>&1`,
        ].join('\n');
        await adapter.exec(script, { timeoutMs: 15_000, maxBytes: 20_000 });
        return targets;
      });
      if (removed.length && Date.now() - lastCleanupLogAt >= CLEANUP_LOG_INTERVAL_MS) {
        lastCleanupLogAt = Date.now();
        eventLog.append({
          level: 'info',
          module: 'wifi',
          operation: 'guard',
          result: 'ok',
          message: `Wi-Fi: сторож убрал пересозданный дубль (id ${removed.join(', ')})`,
          details: { removed, suppressed: loadWifiSuppressions() },
        });
      }
      return removed;
    } finally {
      cleaning = null;
    }
  })();
  return cleaning;
}

export function startWifiGuard(intervalMs = GUARD_INTERVAL_MS): void {
  if (timer) return;
  timer = setInterval(() => {
    void cleanupSuppressedDuplicates().catch(() => undefined);
  }, intervalMs);
  timer.unref();
}

export function stopWifiGuard(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = null;
}
