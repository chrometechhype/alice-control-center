import AdmZip from 'adm-zip';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { dataDir } from './config.ts';
import { AccError } from './errors.ts';

const execFileAsync = promisify(execFile);

/**
 * Host tools run on the computer that serves the panel (or on the phone app itself): ffmpeg for
 * Ogg Opus conversion and OpenSSH as a fallback client. Both are fetched or installed per platform.
 */

export const toolsDir = path.join(dataDir, 'tools');

const FFMPEG_VERSION = 'b6.1.1';
const FFMPEG_BASE = `https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_VERSION}`;
const FFMPEG_PLATFORMS = new Set([
  'win32-x64',
  'linux-x64',
  'linux-arm64',
  'linux-arm',
  'linux-ia32',
  'darwin-x64',
  'darwin-arm64',
]);
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
const INSTALL_TIMEOUT_MS = 600_000;

export const OPENSSH_WIN_URL =
  'https://github.com/PowerShell/Win32-OpenSSH/releases/latest/download/OpenSSH-Win64.zip';

export function ffmpegPlatformKey(platform: string = process.platform, arch: string = process.arch): string | null {
  const key = `${platform}-${arch}`;
  return FFMPEG_PLATFORMS.has(key) ? key : null;
}

export function ffmpegAssetUrl(platform: string = process.platform, arch: string = process.arch): string | null {
  const key = ffmpegPlatformKey(platform, arch);
  return key ? `${FFMPEG_BASE}/ffmpeg-${key}.gz` : null;
}

export function ffmpegExeName(platform: string = process.platform): string {
  return platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

export interface PackageInstallPlan {
  manager: string;
  label: string;
  command: string;
  args: string[];
}

const PACKAGE_PLANS: Record<string, PackageInstallPlan> = {
  'apt-get': {
    manager: 'apt-get',
    label: 'apt-get',
    command: 'env',
    args: ['DEBIAN_FRONTEND=noninteractive', 'apt-get', 'install', '-y', 'openssh-client'],
  },
  dnf: { manager: 'dnf', label: 'dnf', command: 'dnf', args: ['install', '-y', 'openssh-clients'] },
  yum: { manager: 'yum', label: 'yum', command: 'yum', args: ['install', '-y', 'openssh-clients'] },
  pacman: { manager: 'pacman', label: 'pacman', command: 'pacman', args: ['-S', '--noconfirm', 'openssh'] },
  zypper: {
    manager: 'zypper',
    label: 'zypper',
    command: 'zypper',
    args: ['--non-interactive', 'install', 'openssh-clients'],
  },
  apk: { manager: 'apk', label: 'apk', command: 'apk', args: ['add', 'openssh-client'] },
  brew: { manager: 'brew', label: 'Homebrew', command: 'brew', args: ['install', 'openssh'] },
};

export function packageInstallPlan(manager: string): PackageInstallPlan | null {
  return PACKAGE_PLANS[manager] ?? null;
}

export type SshInstallPlan =
  | { kind: 'zip'; url: string; exe: string }
  | { kind: 'package'; candidates: string[] }
  | { kind: 'unsupported'; reason: string };

export function sshInstallPlan(platform: string = process.platform, arch: string = process.arch): SshInstallPlan {
  if (platform === 'win32') {
    if (arch === 'x64') return { kind: 'zip', url: OPENSSH_WIN_URL, exe: 'ssh.exe' };
    return { kind: 'unsupported', reason: `Win32-OpenSSH не публикует сборку для ${arch}` };
  }
  if (platform === 'darwin') {
    return { kind: 'package', candidates: ['brew'] };
  }
  if (platform === 'linux') {
    return { kind: 'package', candidates: ['apt-get', 'dnf', 'yum', 'pacman', 'zypper', 'apk'] };
  }
  return { kind: 'unsupported', reason: `Установка OpenSSH не поддерживается на платформе ${platform}` };
}

export type Elevation = 'root' | 'pkexec' | 'sudo-n';

export function elevatedCommand(
  plan: PackageInstallPlan,
  elevation: Elevation,
  platform: string = process.platform,
): { file: string; args: string[] } {
  if (elevation === 'root') return { file: plan.command, args: [...plan.args] };
  if (elevation === 'pkexec' && platform !== 'darwin') {
    return { file: 'pkexec', args: [plan.command, ...plan.args] };
  }
  return { file: 'sudo', args: ['-n', plan.command, ...plan.args] };
}

export function resolveElevation(options: {
  uid: number | null;
  hasPkexec: boolean;
  hasDisplay: boolean;
  platform?: string;
}): Elevation {
  if (options.uid === 0 || options.uid == null) return 'root';
  if (options.platform !== 'darwin' && options.hasPkexec && options.hasDisplay) return 'pkexec';
  return 'sudo-n';
}

interface ToolSpec {
  name: string;
  label: string;
  exe: (platform: string) => string;
  url: (platform: string, arch: string) => string;
  installable: boolean;
}

const SPECS: Record<string, ToolSpec> = {
  ffmpeg: {
    name: 'ffmpeg',
    label: 'ffmpeg',
    exe: ffmpegExeName,
    url: (platform, arch) => ffmpegAssetUrl(platform, arch) ?? '',
    installable: true,
  },
  ssh: {
    name: 'ssh',
    label: 'OpenSSH',
    exe: (platform) => (platform === 'win32' ? 'ssh.exe' : 'ssh'),
    url: (platform, arch) => {
      const plan = sshInstallPlan(platform, arch);
      return plan.kind === 'zip' ? plan.url : '';
    },
    installable: true,
  },
};

export function localToolPath(name: string): string | null {
  const spec = SPECS[name];
  if (!spec) return null;
  const file = path.join(toolsDir, spec.exe(process.platform));
  return fs.existsSync(file) ? file : null;
}

export function installedTools(): string[] {
  return Object.keys(SPECS).filter((name) => localToolPath(name));
}

export type ToolJobState = 'downloading' | 'unpacking' | 'installing' | 'done' | 'error';

export interface ToolJob {
  name: string;
  state: ToolJobState;
  /** Bytes received so far, so the panel can show a real progress bar instead of a spinner. */
  received: number;
  total: number | null;
  message?: string;
  startedAt: number;
}

const jobs = new Map<string, ToolJob>();

export function toolJobs(): ToolJob[] {
  return [...jobs.values()];
}

async function runCommand(
  file: string,
  args: string[],
  timeout = 10_000,
  env?: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
      env: env ?? process.env,
    });
    return { ok: true, stdout, stderr };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message ?? '' };
  }
}

async function findOnPath(name: string): Promise<string | null> {
  if (process.platform === 'win32') {
    const result = await runCommand('where.exe', [name]);
    if (!result.ok) return null;
    return result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? null;
  }
  const result = await runCommand('sh', ['-c', `command -v ${name}`]);
  if (!result.ok) return null;
  const value = result.stdout.split('\n').map((line) => line.trim()).find(Boolean);
  return value ?? null;
}

async function download(url: string, job: ToolJob): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INSTALL_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!response.ok) {
      throw new AccError('TOOL_DOWNLOAD', `Сервер отдал ${response.status} вместо архива`, 502);
    }
    const length = Number(response.headers.get('content-length') ?? 0);
    job.total = Number.isFinite(length) && length > 0 ? length : null;

    if (!response.body) {
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length > MAX_ARCHIVE_BYTES) {
        throw new AccError('TOOL_DOWNLOAD', 'Архив инструмента слишком большой', 502);
      }
      job.received = buffer.length;
      return buffer;
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      received += value.byteLength;
      if (received > MAX_ARCHIVE_BYTES) {
        controller.abort();
        throw new AccError('TOOL_DOWNLOAD', 'Архив инструмента больше 512 МБ — установка остановлена', 502);
      }
      chunks.push(Buffer.from(value));
      job.received = received;
    }
    return Buffer.concat(chunks);
  } catch (error) {
    if (error instanceof AccError) throw error;
    throw new AccError(
      'TOOL_DOWNLOAD',
      'Не удалось скачать инструмент. Проверьте интернет и брандмауэр, либо положите файл вручную в папку data/tools.',
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}

function ensureToolsDir(): void {
  try {
    fs.mkdirSync(toolsDir, { recursive: true });
  } catch {
    throw new AccError(
      'TOOL_NO_WRITE',
      `Папка ${toolsDir} недоступна для записи. Запустите панель из папки пользователя или с правами на запись.`,
      500,
    );
  }
}

function writeExecutable(target: string, data: Buffer): void {
  const tmp = `${target}.${process.pid}.${Date.now().toString(36)}.tmp`;
  fs.writeFileSync(tmp, data);
  if (process.platform !== 'win32') fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, target);
}

/**
 * The download/package install runs in the background: a large fetch or apt-get must survive a
 * closed tab, and the panel needs somewhere to report progress from.
 */
export function startInstall(name: string, onSettled?: () => void): ToolJob {
  if (!SPECS[name]) {
    throw new AccError('TOOL_UNKNOWN', `Неизвестный инструмент: ${name}`, 400);
  }
  const running = jobs.get(name);
  if (running && (running.state === 'downloading' || running.state === 'unpacking' || running.state === 'installing')) {
    return running;
  }

  const job: ToolJob = { name, state: 'downloading', received: 0, total: null, startedAt: Date.now() };
  jobs.set(name, job);
  void installTool(name, job)
    .then(() => {
      job.state = 'done';
      onSettled?.();
    })
    .catch((error: unknown) => {
      job.state = 'error';
      job.message = error instanceof AccError ? error.message : 'Не удалось установить инструмент';
      onSettled?.();
    });
  return job;
}

async function installFfmpeg(job: ToolJob): Promise<{ path: string; files: string[] }> {
  const url = ffmpegAssetUrl();
  if (!url) {
    throw new AccError(
      'TOOL_PLATFORM',
      `Нет готовой сборки ffmpeg для ${process.platform}-${process.arch}. Поддерживаются: ${[...FFMPEG_PLATFORMS].join(', ')}. Установите ffmpeg вручную через пакетный менеджер.`,
      400,
    );
  }
  ensureToolsDir();
  const archive = await download(url, job);
  job.state = 'unpacking';
  let binary: Buffer;
  try {
    binary = zlib.gunzipSync(archive, { maxOutputLength: MAX_UNPACKED_BYTES });
  } catch {
    throw new AccError('TOOL_ARCHIVE', 'Архив ffmpeg скачался повреждённым. Попробуйте ещё раз.', 502);
  }
  if (!binary.length) throw new AccError('TOOL_ARCHIVE', 'Пустой архив ffmpeg', 502);
  const target = path.join(toolsDir, ffmpegExeName());
  writeExecutable(target, binary);
  return { path: target, files: [path.basename(target)] };
}

async function installSsh(job: ToolJob): Promise<{ path: string; files: string[] }> {
  const existing = await findOnPath('ssh');
  if (existing) return { path: existing, files: [] };

  const plan = sshInstallPlan();
  if (plan.kind === 'unsupported') {
    throw new AccError('TOOL_PLATFORM', plan.reason, 400);
  }
  ensureToolsDir();

  if (plan.kind === 'zip') {
    const archive = await download(plan.url, job);
    job.state = 'unpacking';
    let zip: AdmZip;
    try {
      zip = new AdmZip(archive);
    } catch {
      throw new AccError('TOOL_ARCHIVE', 'Архив OpenSSH скачался повреждённым. Попробуйте ещё раз.', 502);
    }
    const keep = /(^|\/)OpenSSH-Win64\/(ssh|scp|sftp)\.exe$|(^|\/)OpenSSH-Win64\/[^/]+\.dll$/i;
    const files: string[] = [];
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory || !keep.test(entry.entryName)) continue;
      const target = path.join(toolsDir, path.basename(entry.entryName));
      fs.writeFileSync(target, entry.getData());
      files.push(path.basename(target));
    }
    const exe = path.join(toolsDir, plan.exe);
    if (!files.length || !fs.existsSync(exe)) {
      throw new AccError('TOOL_ARCHIVE', `В архиве OpenSSH не нашлось ${plan.exe}`, 502);
    }
    return { path: exe, files };
  }

  // Unix: install through the platform's package manager. Never prompt on a hidden terminal.
  let manager: string | null = null;
  for (const candidate of plan.candidates) {
    if (await findOnPath(candidate)) {
      manager = candidate;
      break;
    }
  }
  if (!manager) {
    throw new AccError(
      'TOOL_NO_MANAGER',
      `ssh не найден, а поддерживаемый пакетный менеджер (${plan.candidates.join(', ')}) не обнаружен. Установите OpenSSH вручную.`,
      400,
    );
  }
  const installPlan = packageInstallPlan(manager);
  if (!installPlan) throw new AccError('TOOL_UNKNOWN', `Нет плана установки для ${manager}`, 400);

  const elevation = resolveElevation({
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    hasPkexec: Boolean(await findOnPath('pkexec')),
    hasDisplay: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
  });
  const command = elevatedCommand(installPlan, elevation);
  job.state = 'installing';
  job.total = null;
  job.received = 0;

  const manualHint = `${installPlan.command} ${installPlan.args.join(' ')}`;
  const result = await runCommand(command.file, command.args, INSTALL_TIMEOUT_MS);
  if (!result.ok) {
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 300);
    const elevationHint =
      elevation === 'sudo-n'
        ? `Нужны права root: выполните «sudo ${manualHint}» вручную или настройте sudo без пароля.`
        : 'Проверьте подключение к репозиториям и повторите.';
    throw new AccError(
      'TOOL_INSTALL',
      `Не удалось установить OpenSSH через ${installPlan.label}${detail ? `: ${detail}` : ''}. ${elevationHint}`,
      502,
    );
  }

  const installed = await findOnPath('ssh');
  if (!installed) {
    throw new AccError(
      'TOOL_INSTALL',
      `Пакет установлен через ${installPlan.label}, но ssh не найден в PATH. Перезапустите панель или проверьте PATH.`,
      502,
    );
  }
  return { path: installed, files: [] };
}

export async function installTool(
  name: string,
  job: ToolJob = { name, state: 'downloading', received: 0, total: null, startedAt: Date.now() },
): Promise<{ path: string; files: string[] }> {
  if (!SPECS[name]) throw new AccError('TOOL_UNKNOWN', `Неизвестный инструмент: ${name}`, 400);
  const existing = localToolPath(name);
  if (existing) return { path: existing, files: [path.basename(existing)] };
  if (name === 'ffmpeg') return installFfmpeg(job);
  return installSsh(job);
}

export interface ToolCatalogEntry {
  name: string;
  label: string;
  url: string;
  installed: boolean;
  path: string | null;
  installable: boolean;
}

export function toolCatalog(): ToolCatalogEntry[] {
  return Object.values(SPECS).map((spec) => ({
    name: spec.name,
    label: spec.label,
    url: spec.url(process.platform, process.arch),
    installed: Boolean(localToolPath(spec.name)),
    path: localToolPath(spec.name),
    installable: spec.installable,
  }));
}
