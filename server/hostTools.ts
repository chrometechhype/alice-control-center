import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ToolCheck } from '../shared/types.ts';
import { ffmpegAssetUrl, localToolPath, sshInstallPlan, toolCatalog, toolJobs, type ToolJob } from './tools.ts';

const execFileAsync = promisify(execFile);

async function run(
  file: string,
  args: string[],
  timeout = 6000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout,
      windowsHide: true,
      maxBuffer: 512 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, stdout: err.stdout ?? '', stderr: err.stderr ?? err.message ?? '' };
  }
}

async function whichTool(name: string): Promise<string | null> {
  // A copy the panel installed itself wins over PATH: the system one may be missing, ancient or
  // broken, and that is exactly why the person pressed «Установить» in the first place.
  const own = localToolPath(name);
  if (own) return own;
  const result =
    process.platform === 'win32'
      ? await run('where.exe', [name])
      : await run('sh', ['-c', `command -v ${name}`]);
  const path = result.stdout.split('\n').map((line) => line.trim()).find(Boolean);
  return path ?? null;
}

export interface HostToolsResult {
  tools: ToolCheck[];
  /** Everything the panel knows how to fetch, whether or not it is missing right now. */
  catalog: ReturnType<typeof toolCatalog>;
  /** Downloads or package installs currently running or just finished, so the panel can show progress. */
  jobs: ToolJob[];
}

export async function checkHostTools(): Promise<HostToolsResult> {
  const tools: ToolCheck[] = [];

  const sshPath = await whichTool('ssh');
  if (sshPath) {
    const sshVersion = await run(sshPath, ['-V']);
    tools.push({
      name: 'OpenSSH',
      available: true,
      version: (sshVersion.stderr || sshVersion.stdout).split('\n')[0],
      path: sshPath,
    });
  } else {
    tools.push({ name: 'OpenSSH', available: false, note: 'SSH-клиент не найден в PATH' });
  }

  const ffmpegPath = await whichTool('ffmpeg');
  if (ffmpegPath) {
    const version = await run(ffmpegPath, ['-version']);
    tools.push({
      name: 'ffmpeg',
      available: true,
      version: version.stdout.split('\n')[0],
      path: ffmpegPath,
      note: 'Нужен для конвертации пользовательских звуков в Ogg Opus',
    });
  } else {
    tools.push({
      name: 'ffmpeg',
      available: false,
      note: 'Конвертация MP3/WAV в Ogg Opus будет недоступна',
    });
  }

  tools.push({
    name: 'Node.js',
    available: true,
    version: process.version,
    path: process.execPath,
  });

  const sshPlan = sshInstallPlan();
  const canInstallSsh = sshPlan.kind !== 'unsupported';
  const canInstallFfmpeg = ffmpegAssetUrl() !== null;

  for (const tool of tools) {
    const key = tool.name === 'ffmpeg' ? 'ffmpeg' : tool.name === 'OpenSSH' ? 'ssh' : null;
    if (!key) continue;
    const own = localToolPath(key);
    tool.canInstall = key === 'ssh' ? canInstallSsh : canInstallFfmpeg;
    tool.local = Boolean(own && tool.path === own);
    if (!tool.available && key === 'ssh' && sshPlan.kind === 'package') {
      tool.note = `${tool.note}. Панель поставит пакет через ${sshPlan.candidates.join(' / ')}.`;
    } else if (!tool.available && key === 'ssh' && sshPlan.kind === 'unsupported') {
      tool.note = `${tool.note}. ${sshPlan.reason}`;
    } else if (!tool.available && key === 'ffmpeg' && !canInstallFfmpeg) {
      tool.note = `${tool.note}. Нет готовой сборки для ${process.platform}-${process.arch}.`;
    }
  }

  return { tools, catalog: toolCatalog(), jobs: toolJobs() };
}
