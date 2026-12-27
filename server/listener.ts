import type http from 'node:http';

/**
 * Runtime owner of the HTTP listener. Node cannot move a listening socket to another address, so a
 * LAN-access toggle closes the server and binds it again on the same port. The PATCH response is
 * already on the wire before this runs, so localhost keeps working and remote clients re-auth.
 */
let server: http.Server | null = null;
let port = 8722;
let host = '127.0.0.1';
let rebinding: Promise<void> | null = null;

export function setListener(nextServer: http.Server, nextPort: number): void {
  server = nextServer;
  port = nextPort;
  host = '127.0.0.1';
}

export function listenerInfo(): { host: string; port: number } {
  return { host, port };
}

export function listeningOn(): string {
  return host;
}

export function startListening(nextHost: string): Promise<void> {
  const srv = server;
  if (!srv) return Promise.reject(new Error('HTTP-сервер ещё не создан'));
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      srv.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      srv.off('error', onError);
      host = nextHost;
      resolve();
    };
    srv.once('error', onError);
    srv.once('listening', onListening);
    srv.listen(port, nextHost);
  });
}

export function stopListening(): Promise<void> {
  if (!server || !server.listening) return Promise.resolve();
  return new Promise<void>((resolve) => {
    server!.close(() => resolve());
    server!.closeAllConnections?.();
  });
}

export function rebindListener(nextHost: string): Promise<void> {
  if (!server) return Promise.reject(new Error('HTTP-сервер ещё не создан'));
  if (nextHost === host) return Promise.resolve();
  if (rebinding) return rebinding.then(() => rebindListener(nextHost));
  const previous = host;
  rebinding = (async () => {
    await stopListening();
    try {
      await startListening(nextHost);
    } catch (error) {
      // Roll back so a failed rebind never leaves the panel without a listener.
      await startListening(previous).catch(() => undefined);
      throw error;
    }
  })().finally(() => {
    rebinding = null;
  });
  return rebinding;
}
