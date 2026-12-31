import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { Client, type ClientChannel, type SFTPWrapper } from 'ssh2';
import type { DeviceConnectionConfig } from '../../shared/types.ts';
import { AccError } from '../errors.ts';
import { explainLanFailure } from '../netPath.ts';
import { dirWalkCommand, parseDirWalk, parseLsLong } from '../parse.ts';
import { shQuote } from '../util.ts';
import type {
  AdapterDirEntry,
  AdapterStat,
  AdapterStats,
  ExecOptions,
  ExecResult,
  StationAdapter,
  StreamExecOptions,
  StreamExecResult,
} from './StationAdapter.ts';

const DEFAULT_TIMEOUT = 20_000;
const DEFAULT_MAX_BYTES = 2_000_000;
const STDERR_MAX_BYTES = 64_000;
const MAX_CHANNELS = 10;
const KEEPALIVE_INTERVAL = 5_000;
/**
 * The station is an embedded Wi-Fi device: a firmware loop or a radio power-save window keeps it
 * from answering for tens of seconds while the session itself is alive. Three missed keepalives
 * (~20 s of silence) declared such a stall a dead link — the journal showed a drop every few
 * minutes, each recovering on the next attempt seconds later. The metrics heartbeat (three failed
 * reads) stays the authoritative death detector, so tolerating ~35 s of silence here keeps
 * sessions through stalls and still finds a truly dead peer quickly.
 */
const KEEPALIVE_COUNT_MAX = 6;
const TRANSIENT_EXEC = /unable to exec|channel open failure|open failed|administratively prohibited|resource shortage/i;
const SFTP_ABSENT = /exit code 127|subsystem request failed|no such file|not found/i;
const NETWORK_BLOCKED = /EACCES|EPERM|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|ETIMEDOUT/i;

/**
 * This dropbear runs no sftp-server: the subsystem request comes back as exit code 127. Probing it
 * again after every reconnect buys nothing, so the answer is remembered per endpoint.
 */
const sftpAbsentEndpoints = new Set<string>();

export class SshAdapter extends EventEmitter implements StationAdapter {
  readonly transport = 'ssh' as const;
  private client: Client | null = null;
  private sftpSession: SFTPWrapper | null = null;
  private sftpBroken = false;
  private connected = false;
  private manualClose = false;
  private closeNotified = false;
  private activeChannels = 0;
  private channelWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private readonly startedAt = Date.now();
  private refusedOpens = 0;
  private timedOutExecs = 0;
  private retries = 0;
  private readonly endpoint: string;
  private connecting = false;
  private connectPromise: Promise<void> | null = null;

  constructor(private readonly config: DeviceConnectionConfig) {
    super();
    this.endpoint = `${config.host}:${config.port ?? 22}`;
    if (sftpAbsentEndpoints.has(this.endpoint)) this.sftpBroken = true;
  }

  isConnected(): boolean {
    return this.connected && this.client !== null;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    // Concurrent callers share the in-flight attempt instead of resolving early on a half-open socket.
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.connectOnce().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async connectOnce(): Promise<void> {
    if (this.connected || this.connecting) return;
    const client = new Client();
    this.client = client;
    this.manualClose = false;
    this.closeNotified = false;
    this.connecting = true;

    const notifyClosed = (reason?: string) => {
      const wasConnected = this.connected;
      this.connected = false;
      this.client = null;
      this.sftpSession = null;
      this.failChannelWaiters();
      if (wasConnected && !this.manualClose && !this.closeNotified) {
        this.closeNotified = true;
        this.emit('closed', reason ?? 'transport closed');
      }
    };

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.connecting = false;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };

      const timer = setTimeout(() => {
        client.end();
        finish(new AccError('SSH_TIMEOUT', 'Истекло время подключения по SSH', 504));
      }, 12_000);

      client.on('ready', () => {
        this.connected = true;
        this.emit('state', 'connected');
        finish();
      });

      client.on('error', (error) => {
        const wasConnected = this.connected;
        // The bare 'transport error' told the journal nothing: 561 of 582 recorded drops carried it
        // while the actual killer — «Keepalive timeout», ECONNRESET, EPIPE — went to the void.
        notifyClosed(`transport error: ${error.message}`);
        if (wasConnected) return;
        this.emit('state', 'error');
        // The diagnosis probes the network and costs a second or two the 12 s budget never planned
        // for; left running, it would report its own timeout instead of the answer.
        clearTimeout(timer);
        void this.explainError(error).then((message) =>
          finish(new AccError('SSH_CONNECT_FAILED', message, 502)),
        );
      });

      client.on('close', () => {
        notifyClosed('transport closed');
      });

      client.on('end', () => {
        if (!this.manualClose && this.connected) {
          notifyClosed('transport ended');
        }
      });

      const options: Record<string, unknown> = {
        host: this.config.host,
        port: this.config.port,
        username: this.config.username,
        readyTimeout: 10_000,
        keepaliveInterval: KEEPALIVE_INTERVAL,
        keepaliveCountMax: KEEPALIVE_COUNT_MAX,
      };

      if (this.config.privateKeyPath) {
        try {
          options.privateKey = fs.readFileSync(this.config.privateKeyPath, 'utf8');
        } catch (error) {
          finish(
            new AccError(
              'SSH_KEY_UNREADABLE',
              `Не удалось прочитать ключ ${this.config.privateKeyPath}: ${
                error instanceof Error ? error.message : String(error)
              }`,
              400,
            ),
          );
          return;
        }
      } else {
        options.password = this.config.password ?? '';
      }

      try {
        client.connect(options);
      } catch (error) {
        finish(
          new AccError(
            'SSH_CONNECT_FAILED',
            error instanceof Error ? error.message : 'Не удалось запустить SSH-клиент',
            502,
          ),
        );
      }
    });
  }

  async disconnect(): Promise<void> {
    this.manualClose = true;
    this.connected = false;
    this.sftpSession = null;
    this.failChannelWaiters();
    if (this.client) {
      this.client.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 3_000);
        this.client?.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      this.client = null;
    }
  }

  private acquireChannel(): Promise<() => void> {
    const notConnected = () => new AccError('NOT_CONNECTED', 'Устройство не подключено', 409);
    if (!this.connected || !this.client) return Promise.reject(notConnected());
    if (this.activeChannels < MAX_CHANNELS) {
      this.activeChannels += 1;
      return Promise.resolve(this.releaseChannel);
    }
    return new Promise<void>((resolve, reject) => {
      this.channelWaiters.push({ resolve, reject });
    }).then(() => {
      if (!this.connected) {
        this.releaseChannel();
        throw notConnected();
      }
      return this.releaseChannel;
    });
  }

  private releaseChannel = (): void => {
    const next = this.channelWaiters.shift();
    if (next) {
      next.resolve();
      return;
    }
    this.activeChannels = Math.max(0, this.activeChannels - 1);
  };

  private failChannelWaiters(): void {
    const waiters = this.channelWaiters.splice(0);
    for (const waiter of waiters) {
      waiter.reject(new AccError('NOT_CONNECTED', 'Устройство не подключено', 409));
    }
  }

  private async withChannel<T>(run: (client: Client) => Promise<T>): Promise<T> {
    const client = this.client;
    if (!client || !this.connected) {
      throw new AccError('NOT_CONNECTED', 'Устройство не подключено', 409);
    }
    const release = await this.acquireChannel();
    try {
      if (!this.connected) {
        throw new AccError('NOT_CONNECTED', 'Устройство не подключено', 409);
      }
      return await run(client);
    } finally {
      release();
    }
  }

  private async runWithRetry<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (
        error instanceof AccError &&
        error.code === 'SSH_EXEC_FAILED' &&
        TRANSIENT_EXEC.test(error.message) &&
        this.connected
      ) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (this.connected) {
          this.retries += 1;
          return run();
        }
      }
      throw error;
    }
  }

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT;
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    return this.withChannel((client) =>
      this.runWithRetry(() => this.execOnce(client, command, timeoutMs, maxBytes)),
    );
  }

  private execOnce(
    client: Client,
    command: string,
    timeoutMs: number,
    maxBytes: number,
  ): Promise<ExecResult> {
    return new Promise<ExecResult>((resolve, reject) => {
      const started = Date.now();
      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          code,
          stdout,
          stderr,
          durationMs: Date.now() - started,
          timedOut,
          truncated,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        this.timedOutExecs += 1;
        finish(null);
        try {
          channel?.close();
        } catch {
          // канал уже мог закрыться
        }
      }, timeoutMs);

      let channel: ClientChannel | undefined;
      client.exec(command, (error, stream) => {
        if (error) {
          this.refusedOpens += 1;
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(new AccError('SSH_EXEC_FAILED', error.message, 502));
          }
          return;
        }
        if (settled) {
          // Таймер успел сработать до колбэка — этот канал никто бы не закрыл, и он остался
          // висеть на сессии до самого разрыва.
          try {
            stream.close();
          } catch {
            // уже закрыт
          }
          return;
        }
        channel = stream;
        // maxBytes counts wire bytes, not UTF-16 code units: Cyrillic output used to pass the cap
        // at two bytes per character and blow past the caller's memory budget.
        stream.on('data', (chunk: Buffer) => {
          if (stdoutBytes >= maxBytes) {
            truncated = true;
            return;
          }
          const room = maxBytes - stdoutBytes;
          if (chunk.length > room) {
            stdout += chunk.subarray(0, room).toString('utf8');
            stdoutBytes = maxBytes;
            truncated = true;
            return;
          }
          stdout += chunk.toString('utf8');
          stdoutBytes += chunk.length;
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          if (stderrBytes >= STDERR_MAX_BYTES) return;
          const room = STDERR_MAX_BYTES - stderrBytes;
          if (chunk.length > room) {
            stderr += chunk.subarray(0, room).toString('utf8');
            stderrBytes = STDERR_MAX_BYTES;
            return;
          }
          stderr += chunk.toString('utf8');
          stderrBytes += chunk.length;
        });
        stream.on('close', (code: number | null) => finish(code));
        stream.on('error', (streamError: Error) => {
          stderr += `\n${streamError.message}`;
          finish(null);
        });
      });
    });
  }

  /**
   * Alice's local TTS IPC is a length-prefixed protobuf conversation: the panel has to write the
   * request and read frames back over the same channel, which `exec` (stdout collected until exit)
   * cannot do. Closing the channel is how the listener is told the conversation is over.
   */
  async streamExec(command: string, options: StreamExecOptions = {}): Promise<StreamExecResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT;
    return this.withChannel((client) =>
      this.runWithRetry(() => this.streamExecOnce(client, command, options, timeoutMs)),
    );
  }

  private streamExecOnce(
    client: Client,
    command: string,
    options: StreamExecOptions,
    timeoutMs: number,
  ): Promise<StreamExecResult> {
    return new Promise<StreamExecResult>((resolve, reject) => {
      const started = Date.now();
      let stderr = '';
      let timedOut = false;
      let stopped = false;
      let settled = false;
      let channel: ClientChannel | undefined;

      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          channel?.close();
        } catch {
          // канал уже мог закрыться
        }
        resolve({
          code,
          stderr,
          durationMs: Date.now() - started,
          timedOut,
          stopped,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        this.timedOutExecs += 1;
        finish(null);
      }, timeoutMs);

      client.exec(command, (error, stream) => {
        if (error) {
          this.refusedOpens += 1;
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(new AccError('SSH_EXEC_FAILED', error.message, 502));
          }
          return;
        }
        if (settled) {
          try {
            stream.close();
          } catch {
            // уже закрыт
          }
          return;
        }
        channel = stream;
        stream.on('data', (chunk: Buffer) => {
          if (settled) return;
          try {
            if (options.onStdout?.(chunk) === true) {
              stopped = true;
              finish(0);
            }
          } catch (parseError) {
            stderr += `\n${parseError instanceof Error ? parseError.message : 'разбор ответа не удался'}`;
            finish(null);
          }
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length >= 4000) return;
          stderr += chunk.toString('utf8');
          if (stderr.length > 4000) stderr = stderr.slice(0, 4000);
        });
        stream.on('close', (code: number | null) => finish(code));
        stream.on('error', (streamError: Error) => {
          stderr += `\n${streamError.message}`;
          finish(null);
        });
        if (options.endInput) {
          try {
            stream.end(options.input);
          } catch (writeError) {
            stderr += `\n${writeError instanceof Error ? writeError.message : 'запись не удалась'}`;
            finish(null);
          }
        } else if (options.input?.length) {
          try {
            stream.write(options.input);
          } catch (writeError) {
            stderr += `\n${writeError instanceof Error ? writeError.message : 'запись не удалась'}`;
            finish(null);
          }
        }
      });
    });
  }

  getStats(): AdapterStats {
    return {
      activeChannels: this.activeChannels,
      queuedWaiters: this.channelWaiters.length,
      maxChannels: MAX_CHANNELS,
      refusedOpens: this.refusedOpens,
      timedOutExecs: this.timedOutExecs,
      retries: this.retries,
      sftpBroken: this.sftpBroken,
      startedAt: this.startedAt,
    };
  }

  async supportsSftp(): Promise<boolean> {
    if (this.sftpSession) return true;
    if (this.sftpBroken) return false;
    try {
      await this.getSftp();
      return true;
    } catch {
      return false;
    }
  }

  private getSftp(): Promise<SFTPWrapper> {
    if (this.sftpSession) return Promise.resolve(this.sftpSession);
    const client = this.client;
    if (!client || !this.connected) {
      return Promise.reject(new AccError('NOT_CONNECTED', 'Устройство не подключено', 409));
    }
    if (this.sftpBroken) {
      return Promise.reject(new AccError('SFTP_UNAVAILABLE', 'SFTP недоступен на этом устройстве', 501));
    }
    return new Promise<SFTPWrapper>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // One slow subsystem answer is not proof the station lacks SFTP: leave sftpBroken alone so
        // the next call can retry instead of degrading every file operation for this session.
        reject(new AccError('SFTP_TIMEOUT', 'SFTP-подсистема не ответила за 8 секунд', 504));
      }, 8000);
      client.sftp((error, sftp) => {
        if (settled) {
          sftp?.end();
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (error) {
          this.sftpBroken = true;
          if (SFTP_ABSENT.test(error.message)) sftpAbsentEndpoints.add(this.endpoint);
          reject(new AccError('SFTP_FAILED', `SFTP недоступен: ${error.message}`, 502));
          return;
        }
        this.sftpSession = sftp;
        resolve(sftp);
      });
    });
  }

  private execBinary(command: string, timeoutMs = 20_000, maxBytes = 20_000_000): Promise<Buffer> {
    return this.withChannel((client) =>
      this.runWithRetry(() => this.execBinaryOnce(client, command, timeoutMs, maxBytes)),
    );
  }

  private execBinaryOnce(
    client: Client,
    command: string,
    timeoutMs: number,
    maxBytes: number,
  ): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const chunks: Buffer[] = [];
      let total = 0;
      let stderr = '';
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(chunks));
        else {
          reject(
            new AccError(
              'REMOTE_COMMAND_FAILED',
              stderr.trim() || `Команда завершилась с кодом ${code ?? 'тайм-аута'}`,
              502,
            ),
          );
        }
      };
      const timer = setTimeout(() => {
        this.timedOutExecs += 1;
        finish(null);
        try {
          channel?.close();
        } catch {
          // канал уже закрыт
        }
      }, timeoutMs);
      let channel: ClientChannel | undefined;
      client.exec(command, (error, stream) => {
        if (error) {
          this.refusedOpens += 1;
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new AccError('SSH_EXEC_FAILED', error.message, 502));
          }
          return;
        }
        if (settled) {
          try {
            stream.close();
          } catch {
            // уже закрыт
          }
          return;
        }
        channel = stream;
        stream.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            finish(null);
            stream.close();
            return;
          }
          chunks.push(chunk);
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < 32_000) stderr += chunk.toString('utf8');
        });
        stream.on('close', (code: number | null) => finish(code));
        stream.on('error', (streamError: Error) => {
          stderr += streamError.message;
          finish(null);
        });
      });
    });
  }

  private writeViaShell(remotePath: string, data: Buffer): Promise<void> {
    return this.withChannel((client) =>
      this.runWithRetry(() => this.writeViaShellOnce(client, remotePath, data)),
    );
  }

  private writeViaShellOnce(client: Client, remotePath: string, data: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      client.exec(`cat > ${shQuote(remotePath)}`, (error, stream) => {
        if (error) {
          this.refusedOpens += 1;
          reject(new AccError('WRITE_FAILED', error.message, 502));
          return;
        }
        let stderr = '';
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        let exitTimer: NodeJS.Timeout | undefined;
        const finish = (ok: boolean) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (exitTimer) clearTimeout(exitTimer);
          if (ok) resolve();
          else reject(new AccError('WRITE_FAILED', stderr.trim() || 'Не удалось записать файл', 502));
        };
        timer = setTimeout(() => {
          if (settled) return;
          this.timedOutExecs += 1;
          settled = true;
          try {
            stream.close();
          } catch {
            // канал уже закрыт
          }
          reject(
            new AccError(
              'WRITE_TIMEOUT',
              `Запись ${remotePath} не завершилась за 30 секунд. Проверьте файл и бэкап.`,
              504,
            ),
          );
        }, 30_000);
        stream.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < 16_000) stderr += chunk.toString('utf8');
        });
        stream.stdout.on('data', () => undefined);
        stream.on('close', (code: number | null) => finish(code === 0));
        // Некоторые BusyBox-серверы присылают exit-status, но не закрывают канал,
        // поэтому не ждём close бесконечно.
        stream.on('exit', (code: number | null) => {
          if (settled) return;
          exitTimer = setTimeout(() => {
            if (settled) return;
            try {
              stream.destroy();
            } catch {
              // канал уже закрыт
            }
            finish(code === 0);
          }, 120);
        });
        stream.on('error', (streamError: Error) => {
          stderr += streamError.message;
          finish(false);
        });
        stream.end(data);
      });
    });
  }

  async readFile(remotePath: string, maxBytes = 8_000_000): Promise<Buffer> {
    if (this.sftpSession || !this.sftpBroken) {
      try {
        const sftp = await this.getSftp();
        return await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          let total = 0;
          let settled = false;
          const stream = sftp.createReadStream(remotePath, { highWaterMark: 64 * 1024 });
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            stream.destroy();
            reject(new AccError('READ_TIMEOUT', `Чтение ${remotePath} не завершилось за 20 секунд`, 504));
          }, 20_000);
          stream.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > maxBytes) {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              stream.destroy();
              reject(new AccError('FILE_TOO_LARGE', `Файл превышает лимит ${maxBytes} байт`, 413));
              return;
            }
            chunks.push(chunk);
          });
          stream.on('error', (error: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(new AccError('READ_FAILED', `Не удалось прочитать ${remotePath}: ${error.message}`, 502));
          });
          stream.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(Buffer.concat(chunks));
          });
        });
      } catch (error) {
        if (error instanceof AccError && error.code === 'FILE_TOO_LARGE') throw error;
      }
    }
    try {
      const data = await this.execBinary(`cat ${shQuote(remotePath)}`, 20_000, maxBytes + 1);
      if (data.length > maxBytes) {
        throw new AccError('FILE_TOO_LARGE', `Файл превышает лимит ${maxBytes} байт`, 413);
      }
      return data;
    } catch (error) {
      if (error instanceof AccError && error.code === 'FILE_TOO_LARGE') throw error;
      throw new AccError(
        'READ_FAILED',
        `Не удалось прочитать ${remotePath}: ${error instanceof Error ? error.message : 'ошибка'}`,
        502,
      );
    }
  }

  async writeFile(remotePath: string, data: Buffer, mode?: number): Promise<void> {
    if (this.sftpSession || !this.sftpBroken) {
      try {
        const sftp = await this.getSftp();
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            // A slow write means a loaded device, not a missing subsystem: drop the possibly
            // wedged session but keep SFTP enabled for the next one, and let the shell fallback
            // (`cat >`) try its own budget instead of failing the write outright.
            this.sftpSession = null;
            reject(
              new AccError(
                'SFTP_WRITE_TIMEOUT',
                `Запись ${remotePath} не завершилась за 25 секунд. Проверьте файл и бэкап.`,
                504,
              ),
            );
          }, 25_000);
          sftp.writeFile(remotePath, data, mode ? { mode } : {}, (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) {
              reject(new AccError('WRITE_FAILED', `Не удалось записать ${remotePath}: ${error.message}`, 502));
              return;
            }
            resolve();
          });
        });
        return;
      } catch (error) {
        if (error instanceof AccError && error.code === 'WRITE_FAILED') {
          throw error;
        }
        // SFTP-сессия недоступна или запись не уложилась в срок — используем shell-канал
      }
    }
    await this.writeViaShell(remotePath, data);
    if (mode !== undefined) {
      await this.exec(`chmod ${mode.toString(8)} ${shQuote(remotePath)}`, { timeoutMs: 5000 });
    }
  }

  async listDir(remotePath: string): Promise<AdapterDirEntry[]> {
    if (this.sftpSession || !this.sftpBroken) {
      try {
        const sftp = await this.getSftp();
        return await new Promise<AdapterDirEntry[]>((resolve, reject) => {
          let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            this.sftpBroken = true;
            this.sftpSession = null;
            reject(new AccError('LIST_TIMEOUT', 'SFTP не ответил за 12 секунд', 504));
          }, 12_000);
          sftp.readdir(remotePath, (error, entries) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (error) {
              reject(new AccError('LIST_FAILED', `Не удалось прочитать каталог: ${error.message}`, 502));
              return;
            }
            resolve(
              entries.map((entry) => ({
                name: entry.filename,
                size: entry.attrs.size,
                mtimeMs: entry.attrs.mtime * 1000,
                mode: entry.attrs.mode,
                isDirectory: entry.attrs.isDirectory(),
                isFile: entry.attrs.isFile(),
                isSymbolicLink: entry.attrs.isSymbolicLink(),
              })),
            );
          });
        });
      } catch {
        // переходим к shell-листингу
      }
    }
    let result = await this.exec(dirWalkCommand(remotePath, true), {
      timeoutMs: 20_000,
      maxBytes: 4_000_000,
    });
    if (result.code !== 0) {
      result = await this.exec(dirWalkCommand(remotePath, false), {
        timeoutMs: 20_000,
        maxBytes: 4_000_000,
      });
    }
    if (result.code !== 0) {
      throw new AccError(
        'LIST_FAILED',
        result.stderr.trim() || `Не удалось прочитать каталог ${remotePath}`,
        502,
      );
    }
    return parseDirWalk(result.stdout);
  }

  async stat(remotePath: string): Promise<AdapterStat> {
    if (this.sftpSession || !this.sftpBroken) {
      try {
        const sftp = await this.getSftp();
        return await new Promise<AdapterStat>((resolve, reject) => {
          sftp.stat(remotePath, (error, attrs) => {
            if (error) {
              reject(new AccError('STAT_FAILED', `Не удалось получить атрибуты: ${error.message}`, 502));
              return;
            }
            resolve({
              size: attrs.size,
              mtimeMs: attrs.mtime * 1000,
              mode: attrs.mode,
              isDirectory: attrs.isDirectory(),
              isFile: attrs.isFile(),
              isSymbolicLink: attrs.isSymbolicLink(),
            });
          });
        });
      } catch {
        // shell fallback
      }
    }
    let result = await this.exec(`ls -ld --full-time ${shQuote(remotePath)}`, {
      timeoutMs: 8000,
      maxBytes: 32_000,
    });
    if (result.code !== 0) {
      result = await this.exec(`ls -ld ${shQuote(remotePath)}`, {
        timeoutMs: 8000,
        maxBytes: 32_000,
      });
    }
    const entry = parseLsLong(result.stdout)[0];
    if (result.code !== 0 || !entry) {
      throw new AccError('STAT_FAILED', `Не удалось получить атрибуты ${remotePath}`, 502);
    }
    return {
      size: entry.size,
      mtimeMs: entry.mtimeMs,
      mode: entry.mode,
      isDirectory: entry.isDirectory,
      isFile: entry.isFile,
      isSymbolicLink: entry.isSymbolicLink,
    };
  }

  async downloadFile(remotePath: string, localPath: string): Promise<void> {
    const data = await this.readFile(remotePath, 50_000_000);
    fs.writeFileSync(localPath, data);
  }

  async uploadFile(localPath: string, remotePath: string): Promise<void> {
    const data = fs.readFileSync(localPath);
    await this.writeFile(remotePath, data);
  }

  private describeError(error: Error): string {
    const message = error.message || 'ошибка SSH';
    if (/authentication methods failed|All configured authentication/i.test(message)) {
      return 'SSH отклонил авторизацию: проверьте пользователя, пароль или ключ';
    }
    if (/ECONNREFUSED/i.test(message)) return 'SSH-порт закрыт: проверьте адрес и порт';
    if (NETWORK_BLOCKED.test(message)) return 'Устройство недоступно по сети';
    if (/timed out while waiting for handshake/i.test(message)) {
      return 'Колонка не ответила на SSH-рукопожатие: проверьте адрес, порт и что станция включена';
    }
    return message;
  }

  /**
   * A socket error is only the symptom. `EACCES` on a LAN address is a filter, not a sleeping
   * speaker, and a user who is told «недоступно по сети» will reboot the station instead of the VPN.
   */
  private async explainError(error: Error): Promise<string> {
    const text = this.describeError(error);
    if (!NETWORK_BLOCKED.test(error.message || '')) return text;
    const diagnosis = await explainLanFailure(this.config.host).catch(() => null);
    return diagnosis ?? text;
  }
}
