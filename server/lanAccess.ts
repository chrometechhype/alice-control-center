import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const FIREWALL_RULE = 'Alice Control Center (panel)';

export interface PanelAddress {
  address: string;
  interface: string;
  netmask: string;
  kind: 'wifi' | 'ethernet' | 'other';
  /** Shares the /24 with the station — the only address a phone on that network can open. */
  reachesStation: boolean;
}

function ipv4ToInt(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

/** Real CIDR comparison: /23, /16 and hotspot /25 subnets all work, not only the assumed /24. */
function sameSubnet(a: string, b: string, netmask: string): boolean {
  const ipA = ipv4ToInt(a);
  const ipB = ipv4ToInt(b);
  const mask = ipv4ToInt(netmask);
  if (ipA == null || ipB == null || mask == null || mask === 0) return false;
  return ((ipA & mask) >>> 0) === ((ipB & mask) >>> 0);
}

function classify(name: string): PanelAddress['kind'] {
  const lowered = name.toLowerCase();
  if (/wi-?fi|wireless|беспровод|wlan|airplay/.test(lowered)) return 'wifi';
  if (/ethernet|eth|гигabit|подключ/.test(lowered)) return 'ethernet';
  return 'other';
}

/**
 * Addresses the panel can be reached at from another device, best candidate first.
 * VPN adapters and loopback are dropped: a phone on the hotspot will never route there.
 */
export function panelAddresses(stationHost?: string | null): PanelAddress[] {
  const result: PanelAddress[] = [];
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      if (entry.address.startsWith('169.254.')) continue;
      // A /32 or a point-to-point mask has no LAN neighbours; skip those adapters.
      const mask = ipv4ToInt(entry.netmask);
      if (mask == null || mask === 0xffffffff) continue;
      result.push({
        address: entry.address,
        interface: name,
        netmask: entry.netmask,
        kind: classify(name),
        reachesStation: Boolean(
          stationHost && ipv4ToInt(stationHost) != null && sameSubnet(entry.address, stationHost, entry.netmask),
        ),
      });
    }
  }
  return result.sort((a, b) => {
    if (a.reachesStation !== b.reachesStation) return a.reachesStation ? -1 : 1;
    const rank = { wifi: 0, ethernet: 1, other: 2 } as const;
    return rank[a.kind] - rank[b.kind] || a.address.localeCompare(b.address, undefined, { numeric: true });
  });
}

export interface FirewallState {
  supported: boolean;
  ruleExists: boolean;
  category: string | null;
  detail: string;
}

/** Windows-only reading of the inbound rule and the network profile of the active adapter. */
export async function firewallState(port: number): Promise<FirewallState> {
  if (process.platform !== 'win32') {
    return { supported: false, ruleExists: false, category: null, detail: '' };
  }
  const safePort = Math.trunc(Number(port));
  const ruleName = FIREWALL_RULE.replace(/'/g, "''");
  let ruleExists = false;
  let category: string | null = null;
  let detail = '';
  try {
    // PowerShell objects are locale-independent; netsh output was localized ("Имя правила").
    const { stdout } = await run(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `$r = Get-NetFirewallRule -DisplayName '${ruleName}' -ErrorAction SilentlyContinue | ` +
          `Get-NetFirewallPortFilter | Where-Object { $_.LocalPort -eq '${safePort}' }; ` +
          `if ($r) { 'ACC_RULE_YES' } else { 'ACC_RULE_NO' }`,
      ],
      { windowsHide: true, timeout: 12_000 },
    );
    ruleExists = stdout.includes('ACC_RULE_YES');
    detail = stdout.trim().slice(0, 400);
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error);
  }
  try {
    const { stdout } = await run(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        'Get-NetConnectionProfile | Sort-Object InterfaceMetric | Select-Object -First 1 -ExpandProperty NetworkCategory',
      ],
      { windowsHide: true, timeout: 8000 },
    );
    category = stdout.trim() || null;
  } catch {
    category = null;
  }
  return { supported: true, ruleExists, category, detail };
}

/**
 * Asks Windows for elevation and opens the inbound port. Nothing is written without the
 * user confirming the UAC prompt.
 */
export async function addFirewallRule(port: number): Promise<void> {
  const safePort = Math.trunc(Number(port));
  if (!Number.isInteger(safePort) || safePort < 1 || safePort > 65535) {
    throw new Error('Некорректный порт для правила брандмауэра');
  }
  // -Wait keeps PowerShell alive until UAC + netsh finish; without it the immediate state read
  // always reported "rule missing" even when the user had just approved it.
  const script =
    `$p = Start-Process netsh -Verb RunAs -Wait -PassThru -ArgumentList ` +
    `'advfirewall firewall add rule name="${FIREWALL_RULE}" dir=in action=allow protocol=TCP localport=${safePort}'; ` +
    `exit $p.ExitCode`;
  await run('powershell', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 120_000 });
  // Elevated netsh can finish a moment after the process exits; poll so the caller sees the truth.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const state = await firewallState(safePort);
    if (state.ruleExists) return;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}
