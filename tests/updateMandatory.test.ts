import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MANDATORY_RELEASE_MARKER,
  isMandatoryRelease,
  summarizeRelease,
} from '../server/update.ts';

describe('mandatory release detection', () => {
  it('reads the invisible marker from release notes', () => {
    expect(isMandatoryRelease({ body: `${MANDATORY_RELEASE_MARKER}\n- fix` })).toBe(true);
    expect(isMandatoryRelease({ body: null })).toBe(false);
    expect(isMandatoryRelease({ body: '## Что нового\n- зимний дизайн' })).toBe(false);
  });

  it('recognises the explicit mandatory heading old panels show in their banner', () => {
    const body = [
      '<!-- acc:mandatory -->',
      '## Обязательное обновление',
      '- **Обязательное обновление до 2.2.0.** Старые версии больше не поддерживаются: установите новую версию.',
    ].join('\n');
    expect(isMandatoryRelease({ body })).toBe(true);
    const highlights = summarizeRelease(body);
    expect(highlights[0]).toContain('Обязательное обновление');
  });
});

describe('backend mandatory update gate', () => {
  const previous = process.env.ACC_DATA_DIR;

  afterEach(() => {
    if (previous === undefined) delete process.env.ACC_DATA_DIR;
    else process.env.ACC_DATA_DIR = previous;
    vi.resetModules();
  });

  it('returns the update while the cached release is newer and marked mandatory', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-update-gate-'));
    process.env.ACC_DATA_DIR = dir;
    vi.resetModules();
    fs.mkdirSync(path.join(dir, 'updates'), { recursive: true });
    const cacheFile = path.join(dir, 'updates', 'cache.json');
    const cache = {
      currentVersion: '0.0.1',
      latestVersion: '99.0.0',
      updateAvailable: true,
      mandatory: true,
      canInstall: true,
      installKind: 'zip',
      repo: 'chrometechhype/alice-control-center',
      releaseUrl: 'https://github.com/chrometechhype/alice-control-center/releases/tag/v99.0.0',
      notes: '',
      highlights: [],
      assetSizeBytes: null,
      publishedAt: null,
      checkedAt: Date.now(),
      assetName: null,
    };
    fs.writeFileSync(cacheFile, JSON.stringify(cache));
    const mod = await import('../server/update.ts');
    expect(mod.mandatoryUpdateNow()).toMatchObject({
      latestVersion: '99.0.0',
      mandatory: true,
      updateAvailable: true,
    });

    fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, mandatory: false }));
    expect(mod.mandatoryUpdateNow()).toBeNull();

    fs.writeFileSync(cacheFile, JSON.stringify({ ...cache, latestVersion: '0.0.0' }));
    expect(mod.mandatoryUpdateNow()).toBeNull();
  });
});
