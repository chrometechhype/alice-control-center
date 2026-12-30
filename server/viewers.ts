import type { WebSocket } from 'ws';

/**
 * Кто прямо сейчас держит панель открытой на этом сервере: открытые WebSocket-соединения панели
 * по идентификатору браузерного профиля (или адресу устройства, если старый клиент его не
 * прислал) и нику, выбранному на экране входа. Сам список остаётся локальным; для глобальной
 * админ-строки наружу уходят только ник и необратимый хэш ключа (см. globalPresence.ts).
 * Две вкладки одного профиля — одно устройство; два профиля на одном компьютере и два устройства
 * за одним NAT — разные зрители.
 */
export interface ViewerRosterEntry {
  key: string;
  address: string;
  nick: string | null;
}

interface Viewer extends ViewerRosterEntry {}

const connections = new Map<WebSocket, Viewer>();

function normalize(address: string | undefined): string {
  if (!address) return 'unknown';
  const plain = address.replace(/^::ffff:/, '');
  if (plain === '::1' || plain.startsWith('127.')) return 'loopback';
  return plain;
}

/** Ник приходит из адресной строки WS-запроса: чистим и ограничиваем, прежде чем где-то показать. */
export function sanitizeNick(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 24);
  return cleaned.length >= 2 ? cleaned : null;
}

/** Идентификатор браузерного профиля из localStorage: только безопасный алфавит и разумная длина. */
export function sanitizeClientId(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  return cleaned.length >= 8 ? cleaned : null;
}

function identityKey(address: string, nick: string | null, client: string | null): string {
  if (client) return `c:${client}`;
  // Старый клиент без clientId: разные ники с одного адреса — разные люди (например, два профиля
  // на одном компьютере), а вкладки без ника схлопываются по адресу.
  return nick ? `a:${address}|n:${nick}` : `a:${address}`;
}

export function trackViewer(
  socket: WebSocket,
  address: string | undefined,
  nick?: string | null,
  client?: string | null,
  onChange?: () => void,
): void {
  const normalized = normalize(address);
  const cleanNick = sanitizeNick(nick);
  const cleanClient = sanitizeClientId(client);
  connections.set(socket, {
    key: identityKey(normalized, cleanNick, cleanClient),
    address: normalized,
    nick: cleanNick,
  });
  let forgotten = false;
  const forget = (): void => {
    if (forgotten) return;
    forgotten = true;
    connections.delete(socket);
    onChange?.();
  };
  socket.once('close', forget);
  socket.once('error', forget);
  onChange?.();
}

export function viewerCount(): number {
  return new Set([...connections.values()].map((viewer) => viewer.key)).size;
}

export function viewerRoster(): ViewerRosterEntry[] {
  const byKey = new Map<string, Viewer>();
  for (const viewer of connections.values()) {
    const existing = byKey.get(viewer.key);
    // Ник последнего соединения с ником живёт, пока хотя бы одна вкладка этого профиля открыта.
    if (!existing || viewer.nick) byKey.set(viewer.key, viewer);
  }
  return [...byKey.values()]
    .map((viewer) => ({ key: viewer.key, address: viewer.address, nick: viewer.nick }))
    .sort(
      (a, b) =>
        a.address.localeCompare(b.address) ||
        (a.nick ?? '').localeCompare(b.nick ?? '') ||
        a.key.localeCompare(b.key),
    );
}

export function viewerIdentities(): Array<{ nick: string | null; address: string }> {
  return viewerRoster().map((viewer) => ({ address: viewer.address, nick: viewer.nick }));
}
