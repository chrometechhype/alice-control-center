import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MIGRATION_MARKER, migrateLegacyData } from '../server/migrate.ts';

let root = '';
let oldProject = '';
let newProject = '';
let oldData = '';
let newData = '';

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-migrate-'));
  oldProject = path.join(root, 'alice-control-center');
  newProject = path.join(root, 'alice-control-center-v2');
  oldData = path.join(oldProject, 'data');
  newData = path.join(newProject, 'data');
  fs.mkdirSync(newData, { recursive: true });
  writeJson(path.join(oldProject, 'package.json'), { name: 'alice-control-center', version: '1.0.0-alpha.33' });
  writeJson(path.join(newProject, 'package.json'), { name: 'alice-control-center', version: '2.0.0' });
  writeJson(path.join(oldData, 'config.json'), {
    connection: { host: '192.168.1.42', port: 2222, username: 'root', password: 'secret' },
    settings: { theme: 'light' },
    ai: { provider: 'custom', baseUrl: 'http://localhost:1', model: 'm', apiKey: 'sk-test' },
  });
  fs.writeFileSync(path.join(oldData, 'events.jsonl'), '{"id":"ev1"}\n');
  writeJson(path.join(oldData, 'led-presets.json'), [{ id: 'p1' }]);
  writeJson(path.join(oldData, 'scenarios.json'), [{ id: 's1' }]);
  fs.mkdirSync(path.join(oldData, 'backups', 'config_1'), { recursive: true });
  fs.writeFileSync(path.join(oldData, 'backups', 'config_1', 'manifest.json'), '{}');
  fs.mkdirSync(path.join(oldData, 'assistant', 'sounds'), { recursive: true });
  fs.writeFileSync(path.join(oldData, 'assistant', 'sounds', 'beep.wav'), 'RIFF');
  // Transient and tooling folders must stay behind.
  fs.mkdirSync(path.join(oldData, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(oldData, 'tools', 'ffmpeg.exe'), 'big');
  fs.mkdirSync(path.join(oldData, 'updates', 'staging'), { recursive: true });
  fs.writeFileSync(path.join(oldData, 'updates', 'state.json'), '{}');
  fs.mkdirSync(path.join(oldData, 'tmp'), { recursive: true });
  fs.writeFileSync(path.join(oldData, 'tmp', 'scratch'), 'x');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function run(overrides: Partial<Parameters<typeof migrateLegacyData>[0]> = {}) {
  return migrateLegacyData({
    targetDataDir: newData,
    projectRoot: newProject,
    standardInstallDir: null,
    documentsDir: null,
    ...overrides,
  });
}

describe('legacy data migration', () => {
  it('copies user data from a sibling v1 folder and leaves transient folders behind', () => {
    const result = run();
    expect(result.migrated).toBe(true);
    expect(result.source).toBe(oldData);
    expect(fs.existsSync(path.join(newData, 'config.json'))).toBe(true);
    expect(fs.existsSync(path.join(newData, 'events.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(newData, 'led-presets.json'))).toBe(true);
    expect(fs.existsSync(path.join(newData, 'backups', 'config_1', 'manifest.json'))).toBe(true);
    expect(fs.existsSync(path.join(newData, 'assistant', 'sounds', 'beep.wav'))).toBe(true);
    expect(fs.existsSync(path.join(newData, 'tools'))).toBe(false);
    expect(fs.existsSync(path.join(newData, 'updates'))).toBe(false);
    expect(fs.existsSync(path.join(newData, 'tmp'))).toBe(false);
    const marker = JSON.parse(fs.readFileSync(path.join(newData, MIGRATION_MARKER), 'utf8'));
    expect(marker.source).toBe(oldData);
    expect(marker.files).toBe(result.files);
    // Source stays untouched.
    expect(fs.existsSync(path.join(oldData, 'config.json'))).toBe(true);
  });

  it('does not run twice or overwrite a configured panel', () => {
    expect(run().migrated).toBe(true);
    fs.writeFileSync(path.join(newData, 'config.json'), JSON.stringify({ connection: { host: 'new-host' } }));
    const again = run();
    expect(again.migrated).toBe(false);
    expect(again.reason).toBe('already-configured');
    expect(JSON.parse(fs.readFileSync(path.join(newData, 'config.json'), 'utf8')).connection.host).toBe('new-host');
  });

  it('replaces a generated config that has no connection yet', () => {
    fs.writeFileSync(path.join(newData, 'config.json'), JSON.stringify({ settings: { theme: 'dark' } }));
    const result = run();
    expect(result.migrated).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(newData, 'config.json'), 'utf8')).connection.host).toBe('192.168.1.42');
  });

  it('ignores sibling v2 folders and finds the v1 one', () => {
    const otherV2 = path.join(root, 'alice-control-center-v3');
    writeJson(path.join(otherV2, 'package.json'), { name: 'alice-control-center', version: '2.1.0' });
    writeJson(path.join(otherV2, 'data', 'config.json'), { connection: { host: 'v2-host' } });
    const result = run();
    expect(result.migrated).toBe(true);
    expect(result.source).toBe(oldData);
  });

  it('prefers the standard install folder when no sibling v1 exists', () => {
    fs.rmSync(oldProject, { recursive: true, force: true });
    const standard = path.join(root, 'standard-install');
    writeJson(path.join(standard, 'package.json'), { name: 'alice-control-center', version: '1.0.0-alpha.20' });
    writeJson(path.join(standard, 'data', 'config.json'), { connection: { host: '10.0.0.1' } });
    const result = run({ standardInstallDir: standard });
    expect(result.migrated).toBe(true);
    expect(result.source).toBe(path.join(standard, 'data'));
  });

  it('finds a v1 project cloned in Documents when the panel is installed elsewhere', () => {
    // Layout of the installed v2: LOCALAPPDATA\AliceControlCenter (v2) + Documents\alice-control-center (v1).
    const installRoot = path.join(root, 'AppData', 'Local', 'AliceControlCenter');
    const installedData = path.join(installRoot, 'data');
    fs.mkdirSync(installedData, { recursive: true });
    writeJson(path.join(installRoot, 'package.json'), { name: 'alice-control-center', version: '2.0.0' });
    const documents = path.join(root, 'Documents');
    const docsOld = path.join(documents, 'alice-control-center');
    fs.cpSync(oldProject, docsOld, { recursive: true });
    // A second v2 copy in Documents must not win over the v1 project.
    const docsV2 = path.join(documents, 'alice-control-center-v2');
    writeJson(path.join(docsV2, 'package.json'), { name: 'alice-control-center', version: '2.0.0' });
    writeJson(path.join(docsV2, 'data', 'config.json'), { connection: { host: 'v2-host' } });
    const result = run({
      targetDataDir: installedData,
      projectRoot: installRoot,
      documentsDir: documents,
    });
    expect(result.migrated).toBe(true);
    expect(result.source).toBe(path.join(docsOld, 'data'));
    const marker = JSON.parse(fs.readFileSync(path.join(installedData, MIGRATION_MARKER), 'utf8'));
    expect(marker.via).toBe('documents');
    expect(fs.existsSync(path.join(installedData, 'led-presets.json'))).toBe(true);
  });

  it('accepts an explicit source folder (project or data)', () => {
    const moved = path.join(root, 'renamed-old-panel');
    fs.cpSync(oldProject, moved, { recursive: true });
    fs.rmSync(oldData, { recursive: true, force: true });
    const result = run({ source: path.join(moved, 'data') });
    expect(result.migrated).toBe(true);
    expect(result.source).toBe(path.join(moved, 'data'));
  });

  it('reports missing and malformed sources instead of copying garbage', () => {
    fs.rmSync(oldProject, { recursive: true, force: true });
    expect(run().reason).toBe('no-legacy');
    const bad = path.join(root, 'broken-old');
    writeJson(path.join(bad, 'package.json'), { name: 'alice-control-center', version: '1.0.0' });
    fs.mkdirSync(path.join(bad, 'data'), { recursive: true });
    fs.writeFileSync(path.join(bad, 'data', 'config.json'), '{not json');
    const result = run({ source: bad });
    expect(result.migrated).toBe(false);
    expect(result.reason).toBe('invalid-legacy');
  });

  it('allows force overwrite only when explicitly requested', () => {
    writeJson(path.join(newData, 'config.json'), { connection: { host: 'current' } });
    expect(run().migrated).toBe(false);
    const forced = run({ allowConfigured: true });
    expect(forced.migrated).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(newData, 'config.json'), 'utf8')).connection.host).toBe('192.168.1.42');
  });

  it('does not re-import after a reset once the migration marker exists', () => {
    expect(run().migrated).toBe(true);
    fs.writeFileSync(path.join(newData, 'config.json'), JSON.stringify({ settings: { theme: 'dark' } }));
    const again = run();
    expect(again.migrated).toBe(false);
    expect(again.reason).toBe('already-migrated');
    expect(JSON.parse(fs.readFileSync(path.join(newData, 'config.json'), 'utf8')).connection).toBeUndefined();
    expect(run({ allowConfigured: true }).migrated).toBe(true);
  });
});
