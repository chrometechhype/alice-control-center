import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { compareVersions, currentVersion, releaseApkAsset, verifySha256 } from '../server/update.ts';

/**
 * Every alpha shares the core 1.0.0, so a comparison that drops the `-alpha.N` suffix makes versions
 * in the line look identical: the panel said «установлена актуальная версия» on alpha.3 while alpha.4
 * was out, and the install never downloaded the archive.
 */
describe('version precedence includes the prerelease', () => {
  it('orders alpha releases by their number', () => {
    expect(compareVersions('1.0.0-alpha.4', '1.0.0-alpha.3')).toBe(1);
    expect(compareVersions('v1.0.0-alpha.3', '1.0.0-alpha.4')).toBe(-1);
  });

  it('compares numeric identifiers by value, not as text', () => {
    expect(compareVersions('1.0.0-alpha.10', '1.0.0-alpha.9')).toBe(1);
    expect(compareVersions('1.0.0-alpha.2', '1.0.0-alpha.10')).toBe(-1);
  });

  it('keeps a prerelease below its release', () => {
    expect(compareVersions('1.0.0', '1.0.0-alpha.4')).toBe(1);
    expect(compareVersions('1.0.0-alpha.4', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0-beta', '1.0.0-alpha.9')).toBe(1);
    expect(compareVersions('1.0.0-alpha.beta', '1.0.0-alpha.1')).toBe(1);
  });

  it('ranks a shorter prerelease lower', () => {
    expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1);
  });

  it('ignores build metadata and equal versions', () => {
    expect(compareVersions('1.0.0-alpha.4+build.7', '1.0.0-alpha.4')).toBe(0);
    expect(compareVersions('1.0.0-alpha.4', '1.0.0-alpha.4')).toBe(0);
  });

  it('still compares major, minor and patch', () => {
    expect(compareVersions('1.0.1', '1.0.0')).toBe(1);
    expect(compareVersions('0.3.0', '1.0.0')).toBe(-1);
  });
});

/**
 * Inside the APK there is no package.json next to the working directory, so a version read only from
 * disk would report '0.0.0' and the phone panel would demand an update to the version it already runs.
 */
describe('the version the panel reports about itself', () => {
  const withEnv = (value: string | undefined, run: () => void): void => {
    const previous = process.env.ACC_APP_VERSION;
    if (value === undefined) delete process.env.ACC_APP_VERSION;
    else process.env.ACC_APP_VERSION = value;
    try {
      run();
    } finally {
      if (previous === undefined) delete process.env.ACC_APP_VERSION;
      else process.env.ACC_APP_VERSION = previous;
    }
  };

  it('takes the version baked into the phone bundle', () => {
    withEnv('1.0.0-alpha.20', () => {
      expect(currentVersion()).toBe('1.0.0-alpha.20');
    });
  });

  it('reads package.json when nothing is baked', () => {
    withEnv(undefined, () => {
      expect(currentVersion()).toMatch(/^\d+\.\d+\.\d+/);
    });
  });
});

describe('APK assets and checksum verification', () => {
  const release = {
    tag_name: 'v2.1.0',
    name: '2.1.0',
    html_url: 'https://github.com/chrometechhype/alice-control-center/releases/tag/v2.1.0',
    body: null,
    published_at: null,
    draft: false,
    prerelease: false,
    assets: [
      {
        name: 'Alice-Control-Center-2.1.0-armv7.apk',
        browser_download_url: 'https://example.test/armv7.apk',
      },
      {
        name: 'Alice-Control-Center-2.1.0-arm64.apk',
        browser_download_url: 'https://example.test/arm64.apk',
      },
      {
        name: 'Alice-Control-Center-1.9.0-arm64.apk',
        browser_download_url: 'https://example.test/old.apk',
      },
      {
        name: 'Alice-Control-Center-2.1.0.zip',
        browser_download_url: 'https://example.test/zip',
      },
    ],
  };

  it('prefers the arm64 APK matching the release version', () => {
    expect(releaseApkAsset(release)?.name).toBe('Alice-Control-Center-2.1.0-arm64.apk');
  });

  it('falls back to armv7, then any APK, and returns null when none exist', () => {
    const armv7Only = {
      ...release,
      assets: release.assets.filter((asset) => !asset.name.includes('arm64')),
    };
    expect(releaseApkAsset(armv7Only)?.name).toBe('Alice-Control-Center-2.1.0-armv7.apk');
    expect(releaseApkAsset({ ...release, assets: [] })).toBeNull();
    expect(releaseApkAsset({ ...release, assets: release.assets.filter((asset) => !asset.name.endsWith('.apk')) })).toBeNull();
  });

  it('accepts a matching SHA-256 and rejects a different one', () => {
    const buffer = Buffer.from('apk-bytes');
    const digest = '3f8b5a5c5c0e1a3b7f9e0f1c2d3e4f5061728394a5b6c7d8e9f0011223344556';
    const actual = createHash('sha256').update(buffer).digest('hex');
    expect(verifySha256(buffer, actual, 'APK')).toBe(actual);
    expect(verifySha256(buffer, actual.toUpperCase(), 'APK')).toBe(actual);
    expect(() => verifySha256(buffer, digest, 'APK')).toThrow();
    expect(() => verifySha256(buffer, 'short', 'APK')).toThrow();
  });
});
