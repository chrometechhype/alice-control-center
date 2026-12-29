import { Router } from 'express';
import { z } from 'zod';
import { connectionManager } from '../connection.ts';
import { AccError } from '../errors.ts';
import { eventLog } from '../events.ts';
import { asyncRoute, sendOk } from '../http.ts';
import { shQuote } from '../util.ts';
import {
  filterSuppressedDuplicates,
  normalizeBssid,
  parseScanResults,
  parseWifiRead,
  removeWpaNetwork,
  removeWpaNetworkBlock,
  upsertWpaNetwork,
  validateWifiInput,
  wifiReadCommand,
  type WifiConnectInput,
} from '../wifi.ts';
import {
  cleanupSuppressedDuplicates,
  clearWifiSuppressions,
  filterWifiStatus,
  loadWifiSuppressions,
  statusHasSuppressedDuplicates,
  suppressWifiDuplicate,
} from '../wifiGuard.ts';

export const wifiRouter = Router();

function safeInterface(value: string): string {
  return /^[a-z0-9_.-]{1,16}$/i.test(value) ? value : 'wlan0';
}

async function readState() {
  const result = await connectionManager.stationRead((adapter) =>
    adapter.exec(wifiReadCommand(), { timeoutMs: 15_000, maxBytes: 160_000 }),
  );
  return parseWifiRead(result.stdout);
}

/** Writes the whole file through a here-document, keeping a one-time backup next to it. */
async function writeConfig(path: string, content: string): Promise<void> {
  const delimiter = `ACC_WPA_${Date.now().toString(36).toUpperCase()}`;
  const quoted = shQuote(path);
  const command = [
    `[ -f ${shQuote(`${path}.acc-bak`)} ] || cp ${quoted} ${shQuote(`${path}.acc-bak`)} 2>/dev/null || true`,
    `cat > ${quoted} <<'${delimiter}'`,
    content.replace(/\s+$/, ''),
    delimiter,
    `chmod 600 ${quoted} 2>/dev/null || true`,
    'echo acc-wifi-written',
  ].join('\n');
  const adapter = await connectionManager.awaitReady(9_000);
  const result = await adapter.exec(command, { timeoutMs: 12_000, maxBytes: 20_000 });
  if (result.code !== 0 || !result.stdout.includes('acc-wifi-written')) {
    throw new AccError(
      'WIFI_CONFIG_WRITE_FAILED',
      `Не удалось записать ${path}: ${(result.stderr || result.stdout).trim().slice(0, 200)}`,
      502,
    );
  }
}

/** Reconfigure + reassociate + wait for COMPLETED, all inside one SSH command. */
async function reconfigureAndWait(iface: string): Promise<{ state: string; ip: string | null }> {
  const name = shQuote(safeInterface(iface));
  const script = [
    `wpa_cli -i ${name} reconfigure >/dev/null 2>&1 || true`,
    `wpa_cli -i ${name} reassociate >/dev/null 2>&1 || true`,
    'i=0',
    'while [ $i -lt 20 ]; do',
    `  st=$(wpa_cli -i ${name} status 2>/dev/null)`,
    '  case "$st" in *"wpa_state=COMPLETED"*) echo "$st"; exit 0;; esac',
    '  sleep 1',
    '  i=$((i+1))',
    'done',
    `wpa_cli -i ${name} status 2>&1`,
  ].join('\n');
  const adapter = await connectionManager.awaitReady(9_000);
  const result = await adapter.exec(script, { timeoutMs: 30_000, maxBytes: 40_000 });
  const text = result.stdout;
  const state = /wpa_state=(\S+)/.exec(text)?.[1] ?? 'UNKNOWN';
  const ip = /ip_address=(\S+)/.exec(text)?.[1] ?? null;
  return { state, ip };
}

wifiRouter.get(
  '/status',
  asyncRoute(async (_req, res) => {
    const { status } = await readState();
    if (statusHasSuppressedDuplicates(status)) {
      void cleanupSuppressedDuplicates().catch(() => undefined);
    }
    sendOk(res, filterWifiStatus(status));
  }),
);

wifiRouter.post(
  '/scan',
  asyncRoute(async (_req, res) => {
    const { status } = await readState();
    if (!status.available) {
      throw new AccError(
        'WIFI_UNAVAILABLE',
        'На прошивке нет wpa_cli — сканирование эфира недоступно. Панель не выдумывает список сетей.',
        409,
      );
    }
    const name = shQuote(safeInterface(status.interface));
    const script = [
      `wpa_cli -i ${name} scan >/dev/null 2>&1 || true`,
      'sleep 4',
      `wpa_cli -i ${name} scan_results 2>&1`,
    ].join('\n');
    const adapter = await connectionManager.awaitReady(9_000);
    const result = await adapter.exec(script, { timeoutMs: 20_000, maxBytes: 200_000 });
    const networks = parseScanResults(result.stdout);
    eventLog.append({
      level: 'info',
      module: 'wifi',
      operation: 'scan',
      result: 'ok',
      message: `Wi-Fi: скан эфира нашёл ${networks.length} сетей`,
      details: { interface: status.interface },
    });
    sendOk(res, { networks, interface: status.interface });
  }),
);

const connectInput = z.object({
  ssid: z.string().min(1, 'Укажите имя сети').max(64, 'Имя сети слишком длинное'),
  password: z.string().max(128).optional(),
  security: z.enum(['open', 'wep', 'wpa', 'wpa2', 'wpa3', 'enterprise']).optional(),
  hidden: z.boolean().optional(),
  priority: z.number().int().min(0).max(100).optional(),
});

wifiRouter.post(
  '/connect',
  asyncRoute(async (req, res) => {
    const parsed = connectInput.safeParse(req.body);
    if (!parsed.success) {
      throw new AccError('BAD_WIFI_INPUT', parsed.error.issues[0]?.message ?? 'Проверьте имя сети и пароль', 400);
    }
    const input: WifiConnectInput = parsed.data;
    validateWifiInput(input);
    if (input.security === 'enterprise') {
      throw new AccError(
        'WIFI_EAP_UNSUPPORTED',
        'Сети 802.1X требуют логин и сертификат — панель их пока не настраивает.',
        400,
      );
    }
    const { status, configText } = await readState();
    if (!status.configPath) {
      throw new AccError(
        'WIFI_CONFIG_MISSING',
        'На станции нет wpa_supplicant.conf — некуда записать сеть. Панель не трогает настройки наугад.',
        409,
      );
    }
    const next = upsertWpaNetwork(configText, input);
    await writeConfig(status.configPath, next);
    const after = await reconfigureAndWait(status.interface);
    const connected = after.state === 'COMPLETED';
    eventLog.append({
      level: connected ? 'success' : 'warn',
      module: 'wifi',
      operation: 'connect',
      result: connected ? 'ok' : 'error',
      message: connected
        ? `Wi-Fi: станция подключена к «${input.ssid}» без перезагрузки`
        : `Wi-Fi: сеть «${input.ssid}» записана, но wpa_supplicant ответил ${after.state}`,
      details: { ssid: input.ssid, interface: status.interface, config: status.configPath },
    });
    if (!connected) {
      throw new AccError(
        'WIFI_NOT_CONNECTED',
        `Сеть «${input.ssid}» записана в ${status.configPath}, wpa_cli reconfigure выполнен, но станция ответила ${after.state}. Проверьте пароль и дальность — файл уже обновлён.`,
        502,
      );
    }
    const state = await readState();
    sendOk(res, {
      connected: true,
      status: filterWifiStatus(state.status),
      ip: after.ip,
      message: `Станция переключилась на «${input.ssid}» без перезагрузки`,
    });
  }),
);

wifiRouter.post(
  '/forget',
  asyncRoute(async (req, res) => {
    const parsed = z
      .object({
        ssid: z.string().min(1),
        id: z.number().int().min(0).max(10_000).optional(),
        blockIndex: z.number().int().min(0).max(10_000).optional(),
        confirm: z.literal(true),
      })
      .safeParse(req.body);
    if (!parsed.success) {
      throw new AccError('CONFIRMATION_REQUIRED', 'Удаление сети требует подтверждения', 400);
    }
    const ssid = parsed.data.ssid;
    const networkId = parsed.data.id;
    const blockIndex = parsed.data.blockIndex;
    const before = await readState();
    const { status, configText } = before;
    if (!status.configPath) {
      throw new AccError('WIFI_CONFIG_MISSING', 'Файл wpa_supplicant.conf не найден', 409);
    }
    const name = shQuote(safeInterface(status.interface));
    const liveBefore = before.status.networks.filter(
      (network) => network.ssid === ssid && network.networkId != null,
    ).length;
    const blockBefore = before.status.networks.filter((network) => network.ssid === ssid).length;

    // The panel sends both the live id and the config block order. Older clients send only the
    // SSID: treat that as "remove every entry for this SSID" instead of silently doing nothing.
    const targetLiveId =
      networkId != null &&
      before.status.networks.some((network) => network.networkId === networkId && network.ssid === ssid)
        ? networkId
        : blockIndex != null && before.status.networks[blockIndex]?.ssid === ssid
          ? before.status.networks[blockIndex].networkId
          : null;
    const removeIndex =
      blockIndex != null && before.status.networks[blockIndex]?.ssid === ssid
        ? blockIndex
        : networkId != null
          ? before.status.networks.findIndex(
              (network) => network.networkId === networkId && network.ssid === ssid,
            )
          : -1;

    const targetNetwork =
      removeIndex >= 0
        ? before.status.networks[removeIndex]
        : targetLiveId != null
          ? before.status.networks.find((network) => network.networkId === targetLiveId) ?? null
          : null;
    const targetBssid = normalizeBssid(targetNetwork?.bssid);
    const targetId = targetNetwork?.id ?? null;
    const targetIsPinnedDuplicate =
      Boolean(targetId && targetBssid) &&
      before.status.networks.some((network) => network.ssid === ssid && network.id !== targetId);

    const replyRemoved = (message: string, removedId: number | null, state: string, networks: typeof before.status.networks) => {
      // maind recreates a BSSID-pinned twin on the next scan even after remove_network + save_config;
      // remember a removed duplicate so the panel keeps it hidden and the guard removes it again.
      if (targetIsPinnedDuplicate && targetBssid) {
        suppressWifiDuplicate(ssid, targetBssid);
      } else if (!targetBssid && targetNetwork) {
        clearWifiSuppressions(ssid);
      }
      void cleanupSuppressedDuplicates().catch(() => undefined);
      const visibleNetworks = filterSuppressedDuplicates(networks, loadWifiSuppressions());
      eventLog.append({
        level: 'warn',
        module: 'wifi',
        operation: 'forget',
        result: 'ok',
        message,
        details: { ssid, id: removedId, state, suppressedBssid: targetIsPinnedDuplicate ? targetBssid : null },
      });
      sendOk(res, { removed: ssid, id: removedId, state, networks: visibleNetworks });
    };

    // Preferred path: remove the exact live network(s) through wpa_cli and persist with save_config.
    // wpa_supplicant owns the file while update_config=1 and silently merges removed entries back
    // from memory if the file is rewritten underneath it; remove_network is the only edit it honours.
    const targetIds =
      targetLiveId != null
        ? [targetLiveId]
        : networkId == null && blockIndex == null
          ? before.status.networks
              .filter((network) => network.ssid === ssid && network.networkId != null)
              .map((network) => network.networkId as number)
          : [];
    if (targetIds.length) {
      const script = [
        ...targetIds.map((id) => `wpa_cli -i ${name} remove_network ${id} 2>&1`),
        `wpa_cli -i ${name} save_config 2>&1`,
      ].join('\n');
      const adapter = await connectionManager.awaitReady(9_000);
      await adapter.exec(script, { timeoutMs: 15_000, maxBytes: 20_000 });
      const afterCli = await readState();
      const liveAfter = afterCli.status.networks.filter(
        (network) => network.ssid === ssid && network.networkId != null,
      ).length;
      const blocksAfter = afterCli.status.networks.filter((network) => network.ssid === ssid).length;
      // Both the live entry and the file block must be gone: remove_network without a successful
      // save_config would otherwise leave the duplicate in wpa_supplicant.conf to return on reload.
      const removed =
        targetLiveId != null
          ? !afterCli.status.networks.some((network) => network.networkId === targetLiveId) &&
            blocksAfter === blockBefore - 1
          : liveAfter === 0 && blocksAfter === 0;
      if (removed) {
        replyRemoved(
          targetLiveId != null
            ? `Wi-Fi: сеть «${ssid}» (id ${targetLiveId}) удалена через wpa_cli`
            : `Wi-Fi: все записи «${ssid}» удалены через wpa_cli`,
          targetLiveId,
          afterCli.status.state,
          afterCli.status.networks,
        );
        return;
      }
    }

    // File-level fallback: drop the selected block (or every block of this SSID for a legacy
    // request), then reconfigure so wpa_supplicant re-reads the cleaned file.
    const next =
      removeIndex >= 0 ? removeWpaNetworkBlock(configText, removeIndex, ssid) : removeWpaNetwork(configText, ssid);
    if (next === configText) {
      throw new AccError('WIFI_NETWORK_NOT_FOUND', `Сети «${ssid}» нет в конфиге`, 404);
    }
    await writeConfig(status.configPath, next);
    const after = await reconfigureAndWait(status.interface);
    let refreshed = await readState();

    const expectedBlocks = removeIndex >= 0 ? blockBefore - 1 : 0;
    const expectedLive = removeIndex >= 0 ? Math.max(0, liveBefore - (targetLiveId != null ? 1 : 0)) : 0;
    let blocksAfter = refreshed.status.networks.filter((network) => network.ssid === ssid).length;
    let liveAfter = refreshed.status.networks.filter(
      (network) => network.ssid === ssid && network.networkId != null,
    ).length;

    if (liveAfter > expectedLive) {
      // The daemon can keep a network it was not asked to remove; drop the exact stale ids and save.
      const staleIds =
        removeIndex < 0
          ? refreshed.status.networks
              .filter((network) => network.ssid === ssid && network.networkId != null)
              .map((network) => network.networkId as number)
          : targetLiveId != null &&
              refreshed.status.networks.some((network) => network.networkId === targetLiveId)
            ? [targetLiveId]
            : [];
      if (staleIds.length) {
        const script = [
          ...staleIds.map((id) => `wpa_cli -i ${name} remove_network ${id} 2>&1`),
          `wpa_cli -i ${name} save_config 2>&1`,
        ].join('\n');
        const adapter = await connectionManager.awaitReady(9_000);
        await adapter.exec(script, { timeoutMs: 15_000, maxBytes: 20_000 });
        refreshed = await readState();
        blocksAfter = refreshed.status.networks.filter((network) => network.ssid === ssid).length;
        liveAfter = refreshed.status.networks.filter(
          (network) => network.ssid === ssid && network.networkId != null,
        ).length;
      }
    }

    if (blocksAfter !== expectedBlocks || liveAfter > expectedLive) {
      throw new AccError(
        'WIFI_FORGET_FAILED',
        `Сеть «${ssid}» осталась в wpa_supplicant (блоков ${blocksAfter}, живых ${liveAfter}) — повторите удаление после обновления списка.`,
        502,
      );
    }

    replyRemoved(
      removeIndex >= 0
        ? `Wi-Fi: сеть «${ssid}» удалена из конфига (блок ${removeIndex + 1})`
        : `Wi-Fi: сеть «${ssid}» удалена из конфига`,
      targetLiveId,
      refreshed.status.state,
      refreshed.status.networks,
    );
  }),
);

wifiRouter.post(
  '/disconnect',
  asyncRoute(async (_req, res) => {
    const { status } = await readState();
    const name = shQuote(safeInterface(status.interface));
    const adapter = await connectionManager.awaitReady(9_000, { verifyShell: true });
    const result = await adapter.exec(`wpa_cli -i ${name} disconnect 2>&1`, { timeoutMs: 10_000, maxBytes: 20_000 });
    // wpa_cli answers "OK" on success; any non-zero exit or explicit FAIL means the link stayed up.
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.code !== 0 || /\bFAIL\b/i.test(output)) {
      throw new AccError(
        'WIFI_DISCONNECT_FAILED',
        result.code !== 0 ? 'Не удалось отключиться от Wi-Fi' : 'wpa_cli отклонил отключение',
        502,
      );
    }
    eventLog.append({
      level: 'warn',
      module: 'wifi',
      operation: 'disconnect',
      result: 'ok',
      message: 'Wi-Fi: wpa_cli disconnect — станция отключена от сети',
      details: { ssid: status.connected?.ssid ?? null },
    });
    sendOk(res, { disconnected: true });
  }),
);
