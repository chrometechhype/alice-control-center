import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { Router } from 'express';
import { z } from 'zod';
import QRCode from 'qrcode';
import { connectionManager } from '../connection.ts';
import {
  bumpSessionEpoch,
  getLanToken,
  lanAddresses,
  loadAiConfig,
  publicAiSettings,
  publicSettings,
  rotateLanToken,
  saveAiConfig,
  updateSettings,
} from '../config.ts';
import { isLoopback, issueSession } from '../auth.ts';
import { asyncRoute, sendOk } from '../http.ts';
import { eventLog } from '../events.ts';
import { AccError } from '../errors.ts';
import { addFirewallRule, FIREWALL_RULE, firewallState, panelAddresses } from '../lanAccess.ts';
import { testAiConnection } from '../ai.ts';
import { listeningOn, rebindListener } from '../listener.ts';
import { AI_PROVIDER_PRESETS, type AiProviderId } from '../../shared/types.ts';

export const settingsRouter = Router();

settingsRouter.get(
  '/',
  asyncRoute(async (_req, res) => {
    sendOk(res, publicSettings());
  }),
);

const patchSchema = z
  .object({
    theme: z.enum(['dark', 'light', 'system']).optional(),
    pollIntervalMs: z.number().int().min(2000).max(60_000).optional(),
    lanAccess: z.boolean().optional(),
    autoConnect: z.boolean().optional(),
    allowlistEnabled: z.boolean().optional(),
  })
  .strict();

settingsRouter.patch(
  '/',
  asyncRoute(async (req, res) => {
    const patch = patchSchema.parse(req.body);
    if (patch.lanAccess === true) getLanToken();
    const before = publicSettings();
    updateSettings(patch);
    if (patch.pollIntervalMs && connectionManager.getStatus().state === 'connected') {
      connectionManager.setPollIntervalMs(patch.pollIntervalMs);
    }
    if (patch.allowlistEnabled !== undefined && patch.allowlistEnabled !== before.allowlistEnabled) {
      eventLog.append({
        level: 'warn',
        module: 'settings',
        operation: 'allowlist',
        result: 'ok',
        message: patch.allowlistEnabled
          ? 'Белые списки терминала и файлов включены'
          : 'Белые списки терминала и файлов отключены: разрешены произвольные команды и пути',
      });
    }
    const lanChanged = patch.lanAccess !== undefined && patch.lanAccess !== before.lanAccess;
    if (lanChanged) {
      // Every session cookie issued under the old LAN-access generation dies here.
      bumpSessionEpoch();
      eventLog.append({
        level: patch.lanAccess ? 'warn' : 'info',
        module: 'settings',
        operation: 'lan-access',
        result: 'ok',
        message: patch.lanAccess
          ? 'Доступ по локальной сети включён: сервер переключён на 0.0.0.0'
          : 'Доступ по локальной сети отключён: сервер слушает только 127.0.0.1',
      });
    }
    sendOk(res, publicSettings());
    if (lanChanged) {
      // The HTTP response needs the current socket: rebind only once it has been flushed.
      res.once('finish', () => {
        void rebindListener(patch.lanAccess ? '0.0.0.0' : '127.0.0.1')
          .catch((error) => console.error('[acc] не удалось сменить адрес прослушивания:', error));
      });
    }
  }),
);

// The token is also the session-signing key. A remote LAN client must never read or rotate it:
// only the owner sitting at the machine (loopback) can see or reissue it.
settingsRouter.get(
  '/token',
  asyncRoute(async (req, res) => {
    if (!isLoopback(req)) {
      throw new AccError('LOOPBACK_ONLY', 'Токен доступа показывается только на самой панели', 403);
    }
    sendOk(res, { token: getLanToken(), lanAddresses: lanAddresses(), port: Number(process.env.ACC_PORT ?? 8722) });
  }),
);

settingsRouter.post(
  '/token/rotate',
  asyncRoute(async (req, res) => {
    if (!isLoopback(req)) {
      throw new AccError('LOOPBACK_ONLY', 'Перевыпуск токена доступен только на самой панели', 403);
    }
    const token = rotateLanToken();
    // Old cookies were signed with the old token. Re-issue the local one so the UI keeps working.
    issueSession(res);
    eventLog.append({
      level: 'warn',
      module: 'settings',
      operation: 'token-rotate',
      result: 'ok',
      message: 'Токен доступа к панели перевыпущен',
    });
    sendOk(res, { token });
  }),
);

settingsRouter.get(
  '/phone-access',
  asyncRoute(async (_req, res) => {
    const port = Number(process.env.ACC_PORT ?? 8722);
    const stationHost = connectionManager.getStatus().host ?? null;
    const addresses = panelAddresses(stationHost);
    sendOk(res, {
      port,
      lanAccess: publicSettings().lanAccess,
      listeningOn: listeningOn(),
      stationHost,
      addresses,
      best: addresses[0]?.address ?? null,
      firewall: await firewallState(port),
    });
  }),
);

settingsRouter.post(
  '/firewall',
  asyncRoute(async (_req, res) => {
    const port = Number(process.env.ACC_PORT ?? 8722);
    if (process.platform !== 'win32') {
      throw new AccError('FIREWALL_UNSUPPORTED', 'Правило брандмауэра настраивается только в Windows', 400);
    }
    await addFirewallRule(port);
    eventLog.append({
      level: 'warn',
      module: 'settings',
      operation: 'firewall-rule',
      result: 'ok',
      message: `Добавлено правило брандмауэра Windows для порта ${port}`,
      details: { rule: FIREWALL_RULE, port },
    });
    sendOk(res, await firewallState(port));
  }),
);

settingsRouter.get(
  '/lan-qr',
  asyncRoute(async (req, res) => {
    const port = Number(process.env.ACC_PORT ?? 8722);
    const stationHost = typeof req.query.station === 'string' ? req.query.station : null;
    const candidates = panelAddresses(stationHost);
    const requested = typeof req.query.address === 'string' ? req.query.address : undefined;
    const address = requested
      ? (candidates.find((item) => item.address === requested)?.address ?? null)
      : (candidates[0]?.address ?? lanAddresses()[0] ?? null);
    if (!address) {
      sendOk(res, { dataUrl: null, url: null, addresses: candidates.map((item) => item.address) });
      return;
    }
    const url = `http://${address}:${port}/`;
    const dataUrl = await QRCode.toDataURL(url, {
      margin: 1,
      width: 320,
      color: { dark: '#0b0d10', light: '#ffffff' },
    });
    sendOk(res, { dataUrl, url, addresses: candidates.map((item) => item.address) });
  }),
);

settingsRouter.get(
  '/ai',
  asyncRoute(async (_req, res) => {
    sendOk(res, publicAiSettings());
  }),
);

const aiProviderIds = AI_PROVIDER_PRESETS.map((item) => item.id) as [AiProviderId, ...AiProviderId[]];

const aiSchema = z
  .object({
    provider: z.enum(aiProviderIds),
    baseUrl: z.string().trim().max(500).optional(),
    model: z.string().trim().max(200).optional(),
    apiKey: z.string().trim().max(600).optional(),
    clearKey: z.boolean().optional(),
  })
  .strict();

function isPrivateAddress(address: string): boolean {
  const value = address.toLowerCase();
  if (value === '::1' || value === '::' || value === '0.0.0.0') return true;
  if (value.startsWith('::ffff:')) return isPrivateAddress(value.slice(7));
  if (isIP(value) === 4) {
    const [a, b] = value.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  // IPv6 unique-local (fc00::/7) and link-local (fe80::/10).
  return /^f[cd][0-9a-f]{2}:/.test(value) || /^fe[89ab][0-9a-f]:/.test(value);
}

/**
 * The panel performs the AI request server-side, so an arbitrary base URL turns it into an SSRF
 * probe. Private/loopback targets are allowed only for local runtimes (Ollama, LM Studio) that are
 * meant to live on this machine.
 */
async function validateBaseUrl(value: string, provider: AiProviderId): Promise<void> {
  if (!value) return;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AccError('BAD_AI_CONFIG', 'Укажите корректный http(s)-адрес ИИ-сервера', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AccError('BAD_AI_CONFIG', 'ИИ-сервер должен использовать http или https', 400);
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const localProvider = provider === 'ollama' || provider === 'lmstudio';
  const hostIsLocalLiteral =
    host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') ||
    (isIP(host) !== 0 && isPrivateAddress(host));
  if (hostIsLocalLiteral) {
    if (localProvider) return;
    throw new AccError(
      'BAD_AI_CONFIG',
      'Локальные и частные адреса разрешены только для Ollama и LM Studio',
      400,
    );
  }
  if (isIP(host) !== 0 && isPrivateAddress(host)) {
    throw new AccError('BAD_AI_CONFIG', 'Адрес ИИ-сервера указывает во внутреннюю сеть', 400);
  }
  if (localProvider) return;
  // A public-looking hostname can still resolve to an internal address (nip.io, DNS rebinding).
  try {
    const resolved = await dns.lookup(host, { all: true, verbatim: true });
    if (resolved.some((entry) => isPrivateAddress(entry.address))) {
      throw new AccError('BAD_AI_CONFIG', 'Имя ИИ-сервера резолвится во внутренний адрес', 400);
    }
  } catch (error) {
    if (error instanceof AccError) throw error;
    throw new AccError('BAD_AI_CONFIG', 'Не удалось разрешить имя ИИ-сервера', 400);
  }
}

settingsRouter.put(
  '/ai',
  asyncRoute(async (req, res) => {
    const body = aiSchema.parse(req.body);
    const preset = AI_PROVIDER_PRESETS.find((item) => item.id === body.provider);
    const existing = loadAiConfig();
    const baseUrl = (body.baseUrl || preset?.baseUrl || '').trim();
    const model = (body.model || preset?.model || '').trim();
    await validateBaseUrl(baseUrl, body.provider);
    const providerChanged = existing.provider !== body.provider;
    const nextKey = body.apiKey
      ? body.apiKey
      : body.clearKey || providerChanged
        ? undefined
        : existing.apiKey;
    saveAiConfig({
      provider: body.provider,
      baseUrl,
      model,
      ...(nextKey ? { apiKey: nextKey } : {}),
    });
    eventLog.append({
      level: 'info',
      module: 'settings',
      operation: 'ai-provider',
      result: 'ok',
      message: `ИИ-провайдер сохранён: ${preset?.label ?? body.provider}`,
      details: { provider: body.provider, model, hasKey: Boolean(nextKey) },
    });
    sendOk(res, publicAiSettings());
  }),
);

settingsRouter.post(
  '/ai/test',
  asyncRoute(async (_req, res) => {
    const config = loadAiConfig();
    if (!config.baseUrl.trim() || !config.model.trim()) {
      throw new AccError('AI_NOT_CONFIGURED', 'Сначала сохраните адрес сервера и модель', 409);
    }
    const result = await testAiConnection(config);
    eventLog.append({
      level: 'success',
      module: 'settings',
      operation: 'ai-test',
      result: 'ok',
      message: `ИИ отвечает: ${result.model}`,
      details: { model: result.model, ms: result.elapsedMs },
    });
    sendOk(res, result);
  }),
);

settingsRouter.get(
  '/auth-check',
  asyncRoute(async (_req, res) => {
    sendOk(res, { ok: true });
  }),
);
