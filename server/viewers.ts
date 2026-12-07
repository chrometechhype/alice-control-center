import type { WebSocket } from 'ws';

/**
 * Кто прямо сейчас держит панель открытой на этом сервере. Счёт живёт только здесь: считаются
 * открытые WebSocket-соединения панели по адресу устройства и нику, выбранному на экране входа,
 * без истории, и никуда не отправляются. Две вкладки на одном устройстве — одно устройство.
 */
interface Viewer {
  address: string;
  nick: string | null;
}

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

export function trackViewer(socket: WebSocket, address: string | undefined, nick?: string | null): void {
  connections.set(socket, { address: normalize(address), nick: sanitizeNick(nick) });
  const forget = (): void => {
    connections.delete(socket);
  };
  socket.once('close', forget);
  socket.once('error', forget);
}

export function viewerCount(): number {
  return new Set([...connections.values()].map((viewer) => viewer.address)).size;
}

export function viewerIdentities(): Array<{ nick: string | null; address: string }> {
  const byAddress = new Map<string, string | null>();
  for (const viewer of connections.values()) {
    const existing = byAddress.get(viewer.address);
    // Ник первого соединения с устройства живёт, пока хотя бы одна вкладка открыта.
    if (existing == null || viewer.nick) byAddress.set(viewer.address, viewer.nick ?? existing ?? null);
  }
  return [...byAddress.entries()]
    .map(([address, nick]) => ({ address, nick }))
    .sort((a, b) => a.address.localeCompare(b.address));
}
