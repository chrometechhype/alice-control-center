import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dataDir, projectRoot } from './config.ts';

/**
 * v2 moved to a new folder, so a fresh install no longer sits on top of the old `data/` by
 * accident. Existing users must keep their connection, AI keys, LED presets, scenarios, journals
 * and backups: on first start, when the new data folder has no working connection yet, the panel
 * looks for a v1 data folder next to itself, in Documents, in the old standard install location,
 * or at ACC_LEGACY_DATA_DIR, and copies the known user data once. The source folder is never
 * modified.
 */
export const MIGRATION_MARKER = 'migration.json';

const LEGACY_FILES = [
  'config.json',
  'assistant.json',
  'events.jsonl',
  'insights.json',
  'led-presets.json',
  'led-state.json',
  'presence.json',
  'scenarios.json',
  'timers.json',
];

const LEGACY_DIRS = ['assistant', 'backups', 'uploads'];

export type MigrationReason =
  | 'migrated'
  | 'already-configured'
  | 'already-migrated'
  | 'no-legacy'
  | 'invalid-legacy'
  | 'same-dir'
  | 'copy-failed';

export interface MigrationResult {
  migrated: boolean;
  reason: MigrationReason;
  source: string | null;
  sourceVersion: string | null;
  files: number;
  bytes: number;
  message: string;
}

export interface MigrateOptions {
  targetDataDir: string;
  projectRoot: string;
  /** Explicit old project folder or old data folder (CLI argument or ACC_LEGACY_DATA_DIR). */
  source?: string | null;
  /** Overwrite a target that already has a connection; the caller is expected to back it up. */
  allowConfigured?: boolean;
  /** Path of the installer's old default installation, overridable for tests. */
  standardInstallDir?: string | null;
  /** User Documents folder scanned for a cloned v1 project; `null` disables the scan in tests. */
  documentsDir?: string | null;
}

interface Candidate {
  dataDir: string;
  version: string;
  via: 'explicit' | 'sibling' | 'documents' | 'standard';
}

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasWorkingConnection(config: unknown): boolean {
  if (!isRecord(config)) return false;
  return isRecord(config.connection) && typeof config.connection.host === 'string' && config.connection.host.trim().length > 0;
}

function legacyConfig(dataFolder: string): Record<string, unknown> | null {
  const config = readJsonFile(path.join(dataFolder, 'config.json'));
  return isRecord(config) ? config : null;
}

function resolveExplicitSource(input: string): string | null {
  const resolved = path.resolve(input);
  if (fs.existsSync(path.join(resolved, 'config.json'))) return resolved;
  if (fs.existsSync(path.join(resolved, 'data', 'config.json'))) return path.join(resolved, 'data');
  return null;
}

function versionOf(dir: string): { name: string; version: string } | null {
  const pkg = readJsonFile(path.join(dir, 'package.json'));
  if (!isRecord(pkg)) return null;
  return {
    name: typeof pkg.name === 'string' ? pkg.name : '',
    version: typeof pkg.version === 'string' ? pkg.version : '',
  };
}

function majorOf(version: string): number {
  const match = /^(\d+)\./.exec(version.trim());
  return match ? Number(match[1]) : 0;
}

function legacyProjectData(dir: string): { dataDir: string; version: string } | null {
  const pkg = versionOf(dir);
  if (!pkg || pkg.name !== 'alice-control-center') return null;
  // v2 and newer are not legacy sources: copying from a sibling v2 would duplicate live state.
  if (majorOf(pkg.version) >= 2) return null;
  const folder = path.join(dir, 'data');
  if (!legacyConfig(folder)) return null;
  return { dataDir: folder, version: pkg.version };
}

function versionWeight(version: string): number {
  const [core, pre] = version.split('-', 2);
  const nums = (core ?? '')
    .split('.')
    .map((part) => Number(part) || 0);
  // A stable release outranks a prerelease of the same core version.
  const base = (nums[0] ?? 0) * 1_000_000 + (nums[1] ?? 0) * 1_000 + (nums[2] ?? 0);
  const preWeight = pre ? 0 : 1;
  return base * 2 + preWeight;
}

function standardInstallRoot(): string {
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'AliceControlCenter');
  }
  return path.join(os.homedir(), '.local', 'share', 'AliceControlCenter');
}

/** Finds the best v1 data folder without touching disk state. */
export function findLegacyData(options: MigrateOptions): Candidate | null {
  if (options.source) {
    const explicit = resolveExplicitSource(options.source);
    if (!explicit) return null;
    const pkg = versionOf(path.dirname(explicit));
    return { dataDir: explicit, version: pkg?.version ?? 'unknown', via: 'explicit' };
  }

  const candidates: Array<{ dataDir: string; version: string; via: Candidate['via'] }> = [];

  const parent = path.dirname(path.resolve(options.projectRoot));
  try {
    const realTarget = fs.realpathSync(options.projectRoot);
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(parent, entry.name);
      try {
        if (fs.realpathSync(dir) === realTarget) continue;
      } catch {
        continue;
      }
      const found = legacyProjectData(dir);
      if (found) candidates.push({ ...found, via: 'sibling' });
    }
  } catch {
    // A project moved to a root or a read-only parent simply has no sibling candidates.
  }

  // The v1 project usually lives in Documents while the installed panel sits in LOCALAPPDATA;
  // without this scan the auto-updated install never sees the owner's Fun Lab and AI settings.
  const documentsRoot =
    options.documentsDir === undefined ? path.join(os.homedir(), 'Documents') : options.documentsDir;
  if (documentsRoot) {
    try {
      for (const entry of fs.readdirSync(documentsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(documentsRoot, entry.name);
        try {
          if (fs.realpathSync(dir) === fs.realpathSync(options.projectRoot)) continue;
        } catch {
          continue;
        }
        const found = legacyProjectData(dir);
        if (found) candidates.push({ ...found, via: 'documents' });
      }
    } catch {
      // No Documents folder (service account, redirected profile) — other candidates still apply.
    }
  }

  const standardRoot = options.standardInstallDir === undefined ? standardInstallRoot() : options.standardInstallDir;
  if (standardRoot) {
    const found = legacyProjectData(standardRoot);
    if (found) candidates.push({ ...found, via: 'standard' });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => versionWeight(b.version) - versionWeight(a.version));
  return candidates[0];
}

function isSameDir(a: string, b: string): boolean {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

function copyLegacyTree(from: string, to: string, copied: string[], root: string): number {
  let bytes = 0;
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      bytes += copyLegacyTree(src, dst, copied, root);
      continue;
    }
    if (!entry.isFile()) continue;
    fs.copyFileSync(src, dst);
    copied.push(path.relative(root, dst).split(path.sep).join('/'));
    bytes += fs.statSync(dst).size;
  }
  return bytes;
}

function result(
  partial: Omit<MigrationResult, 'files' | 'bytes'> & { files?: number; bytes?: number },
): MigrationResult {
  return { files: 0, bytes: 0, ...partial };
}

/**
 * Copies the user data of a v1 installation into the target data folder. Safe to call on every
 * start: it returns `already-configured` once the target has its own connection or `no-legacy` when
 * there is nothing to import.
 */
export function migrateLegacyData(options: MigrateOptions): MigrationResult {
  const target = path.resolve(options.targetDataDir);
  let targetConfig: Record<string, unknown> | null = null;
  try {
    targetConfig = legacyConfig(target);
  } catch {
    targetConfig = null;
  }
  const targetHasConfig = fs.existsSync(path.join(target, 'config.json'));
  if (!options.allowConfigured && targetHasConfig && (targetConfig === null || hasWorkingConnection(targetConfig))) {
    return result({
      migrated: false,
      reason: 'already-configured',
      source: null,
      sourceVersion: null,
      message: 'В панели уже есть настройки подключения — перенос не требуется',
    });
  }

  // The marker stops an automatic re-import if the owner later resets the connection: the old
  // folder may still sit nearby with stale credentials. Only an explicit --force repeats it.
  if (!options.allowConfigured && fs.existsSync(path.join(target, MIGRATION_MARKER))) {
    return result({
      migrated: false,
      reason: 'already-migrated',
      source: null,
      sourceVersion: null,
      message: 'Данные уже переносились ранее; для повторного переноса запустите npm run migrate -- --force',
    });
  }

  if (options.source && !resolveExplicitSource(options.source)) {
    return result({
      migrated: false,
      reason: 'invalid-legacy',
      source: options.source,
      sourceVersion: null,
      message: `По пути ${options.source} нет папки data с config.json`,
    });
  }

  const candidate = findLegacyData(options);
  if (!candidate) {
    return result({
      migrated: false,
      reason: 'no-legacy',
      source: null,
      sourceVersion: null,
      message: 'Папка данных предыдущей версии не найдена',
    });
  }
  if (isSameDir(candidate.dataDir, target)) {
    return result({
      migrated: false,
      reason: 'same-dir',
      source: candidate.dataDir,
      sourceVersion: candidate.version,
      message: 'Источник и приёмник — одна и та же папка данных',
    });
  }
  if (!legacyConfig(candidate.dataDir)) {
    return result({
      migrated: false,
      reason: 'invalid-legacy',
      source: candidate.dataDir,
      sourceVersion: candidate.version,
      message: `Файл config.json в ${candidate.dataDir} повреждён или отсутствует — перенос отменён`,
    });
  }

  const copied: string[] = [];
  let bytes = 0;
  try {
    fs.mkdirSync(target, { recursive: true });
    for (const name of LEGACY_FILES) {
      const src = path.join(candidate.dataDir, name);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(target, name);
      fs.copyFileSync(src, dst);
      copied.push(name);
      bytes += fs.statSync(dst).size;
    }
    for (const name of LEGACY_DIRS) {
      const src = path.join(candidate.dataDir, name);
      if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) continue;
      bytes += copyLegacyTree(src, path.join(target, name), copied, target);
    }
    const marker = {
      migratedAt: Date.now(),
      source: candidate.dataDir,
      sourceVersion: candidate.version,
      via: candidate.via,
      files: copied.length,
      bytes,
    };
    fs.writeFileSync(path.join(target, MIGRATION_MARKER), JSON.stringify(marker, null, 2), { mode: 0o600 });
  } catch (error) {
    return result({
      migrated: false,
      reason: 'copy-failed',
      source: candidate.dataDir,
      sourceVersion: candidate.version,
      message: `Не удалось перенести данные: ${error instanceof Error ? error.message : String(error)}`,
    });
  }

  return result({
    migrated: true,
    reason: 'migrated',
    source: candidate.dataDir,
    sourceVersion: candidate.version,
    files: copied.length,
    bytes,
    message: `Данные из ${candidate.dataDir} перенесены: ${copied.length} файл(ов), ${(bytes / 1024 / 1024).toFixed(2)} МиБ`,
  });
}

/** Startup wrapper: explicit env path wins, otherwise sibling and standard-install detection. */
export function migrateLegacyDataOnStartup(): MigrationResult {
  return migrateLegacyData({
    targetDataDir: dataDir,
    projectRoot,
    source: process.env.ACC_LEGACY_DATA_DIR?.trim() || null,
  });
}
