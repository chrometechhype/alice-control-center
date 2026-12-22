import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ROUTE_SCRIPT } from '../server/audioRoute.ts';

/**
 * The script is shell, so the only honest check of the risky parts — reading a firmware's own ALSA
 * config and patching quasar.cfg — is to run it. Git Bash ships `sh` and `awk` on Windows; a
 * machine without them skips these, exactly as the syntax check above does.
 */
let shellPath: string | null | undefined;

function findShell(): string | null {
  if (shellPath !== undefined) return shellPath;
  const candidates =
    process.platform === 'win32'
      ? ['sh', 'C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe']
      : ['sh'];
  for (const candidate of candidates) {
    const check = spawnSync(candidate, ['-c', 'command -v awk'], { encoding: 'utf8' });
    if (!check.error && check.status === 0) {
      shellPath = candidate;
      return candidate;
    }
  }
  shellPath = null;
  return null;
}

function scriptFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-route-'));
  const script = path.join(dir, 'route.sh');
  fs.writeFileSync(script, ROUTE_SCRIPT);
  return script;
}

function runScript(args: string[]): { status: number | null; stdout: string; stderr: string } | null {
  const shell = findShell();
  if (!shell) return null;
  const run = spawnSync(shell, [scriptFile(), ...args], { encoding: 'utf8' });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

function render(fixture: string, address = 'AA:BB:CC:DD:EE:FF'): string | null {
  const run = runScript(['render', fixture, address]);
  if (!run) return null;
  expect(run.status, run.stderr).toBe(0);
  return run.stdout;
}

function overlayRender(fixture: string): { status: number | null; stdout: string; stderr: string } | null {
  return runScript(['overlay-render', fixture]);
}

const fixture = (name: string) => path.join('tests', 'fixtures', name);

const countDefault = (text: string) => (text.match(/^pcm\.!default \{/gm) ?? []).length;

describe('the headphone route script', () => {
  it('is valid shell', () => {
    const shell = findShell();
    if (!shell) return;
    const check = spawnSync(shell, ['-n'], { input: ROUTE_SCRIPT, encoding: 'utf8' });
    expect(check.error).toBeUndefined();
    expect(check.stderr).toBe('');
  });

  it('carries no TypeScript comments, which the column would try to execute', () => {
    expect(ROUTE_SCRIPT).not.toContain('/**');
    expect(ROUTE_SCRIPT).not.toMatch(/^\s*\* /m);
  });

  it('carries no backticks, which would end the template literal it lives in', () => {
    expect(ROUTE_SCRIPT).not.toContain('`');
  });

  it('picks the config this firmware can be steered through instead of assuming one path', () => {
    expect(ROUTE_SCRIPT).toContain('layout_of()');
    expect(ROUTE_SCRIPT).toMatch(/if \[ -e "\$VOL" \]; then\s+echo tmp/);
    expect(ROUTE_SCRIPT).toMatch(/elif \[ -f "\$ETC" \]; then\s+echo etc/);
    expect(ROUTE_SCRIPT).toContain('ACC_NO_LAYOUT');
  });

  it('mounts the copy over the read-only config and takes the mount off again', () => {
    expect(ROUTE_SCRIPT).toContain('mount --bind "$ACOPY" "$ETC"');
    expect(ROUTE_SCRIPT).toContain('umount "$ETC"');
    // Writing into the mounted file, not replacing it: mv would leave the mount on the old inode.
    expect(ROUTE_SCRIPT).toContain('cat "$NEW" > "$ACOPY"');
  });

  it('defines the mixer chain: three FIFO sources, one BlueALSA output, stock capture', () => {
    expect(ROUTE_SCRIPT).toContain('type plug');
    expect(ROUTE_SCRIPT).toContain('type file');
    expect(ROUTE_SCRIPT).toContain('file \\"/tmp/acc-mix/$1.fifo\\"');
    expect(ROUTE_SCRIPT).toContain('profile \\"a2dp\\"');
    expect(ROUTE_SCRIPT).toContain('playback.pcm \\"acc_voice\\"');
    expect(ROUTE_SCRIPT).toContain('capture.pcm \\"$3\\"');
    expect(ROUTE_SCRIPT).toContain('ACC_CHAIN ok');
  });

  it('checks the A2DP transport before touching the station ALSA config', () => {
    expect(ROUTE_SCRIPT).toContain('bluealsa-aplay -L');
    expect(ROUTE_SCRIPT).toContain('DEV=$ADDR,PROFILE=a2dp');
    expect(ROUTE_SCRIPT).toContain('ACC_NO_A2DP');
  });

  it('rolls the ALSA config and overlay back when the mixer or a daemon restart fails', () => {
    expect(ROUTE_SCRIPT).toContain('rollback_enable()');
    expect(ROUTE_SCRIPT).toContain('overlay_disable');
    expect(ROUTE_SCRIPT).toContain('restore_alsa');
    expect(ROUTE_SCRIPT).toContain('ACC_ROLLED_BACK');
    expect(ROUTE_SCRIPT).toContain('ACC_ROUTE_ON');
  });

  it('restarts platformd after applying the overlay and before the mixer opens A2DP', () => {
    expect(ROUTE_SCRIPT).toMatch(/if \[ "\$ov" = "ACC_OVERLAY_ON" \]; then\s+if ! restart_platformd/);
    expect(ROUTE_SCRIPT.indexOf('if ! restart_platformd; then')).toBeLessThan(
      ROUTE_SCRIPT.indexOf('if ! start_mixer; then'),
    );
  });

  it('stops the mixer gracefully before killing it', () => {
    expect(ROUTE_SCRIPT).toContain('kill "$pid"');
    expect(ROUTE_SCRIPT).toContain('kill -9 "$pid"');
    expect(ROUTE_SCRIPT).toContain('restart-mixer');
    expect(ROUTE_SCRIPT).toContain('mixer_health');
  });
});

describe('the chain rendered from a real config', () => {
  it('leaves the Лайт 2 volume file as it was, plus our chain', () => {
    const text = render(fixture('asound-lite2-vol.conf'));
    if (!text) return;
    expect(text).toContain('pcm.speakers {');
    expect(countDefault(text)).toBe(1);
    expect(text).toContain('capture.pcm "multi_capture"');
    expect(text).toContain('name "Master Playback Volume"');
    expect(text).toContain('device "AA:BB:CC:DD:EE:FF"');
    expect(text).toContain('slave.pcm "acc_bt_raw"');
    expect(text).toContain('pcm.acc_bt_out {');
    expect(text).toContain('playback.pcm "acc_voice"');
  });

  it('puts the plug around each FIFO so the files always get 48 kHz stereo S16_LE', () => {
    const text = render(fixture('asound-lite2-vol.conf'));
    if (!text) return;
    for (const source of ['voice', 'music', 'clip']) {
      const block = new RegExp(
        `pcm\\.acc_${source} \\{\\s+type plug\\s+slave \\{\\s+pcm \\{\\s+type file[\\s\\S]*?file "/tmp/acc-mix/${source}\\.fifo"[\\s\\S]*?format S16_LE[\\s\\S]*?channels 2[\\s\\S]*?rate 48000`,
      );
      expect(text).toMatch(block);
    }
    expect(text).not.toMatch(/pcm\.acc_voice \{\s+type file/);
  });

  it('takes the stock default out of a single-file config and keeps its mic and its volume knob', () => {
    const text = render(fixture('asound-single-file.conf'));
    if (!text) return;
    // Two definitions of pcm.!default would leave it to luck which one ALSA obeys.
    expect(countDefault(text)).toBe(1);
    expect(text).toContain('capture.pcm "mic_array"');
    expect(text).toContain('name "Speaker Playback Volume"');
    expect(text).toContain('pcm.mic_array {');
    expect(text).toContain('playback.pcm "acc_voice"');
  });

  it('keeps the include line that the Лайт 2 root config uses', () => {
    const text = render(fixture('asound-lite2-etc.conf'));
    if (!text) return;
    expect(countDefault(text)).toBe(1);
    expect(text).toContain('</tmp/asound-vol.conf>');
    expect(text).toContain('capture.pcm "multi_capture"');
  });
});

describe('the quasar config overlay', () => {
  it('removes bluetooth_player and retargets only audioclient music output', () => {
    const run = overlayRender(fixture('quasar-overlay.cfg'));
    if (!run) return;
    expect(run.status, run.stderr).toBe(0);
    const patched = JSON.parse(run.stdout);
    expect(patched.aliced.supportedFeatures).not.toContain('bluetooth_player');
    expect(patched.aliced.supportedFeatures).toContain('directive_sequencer');
    expect(patched.audioclient.controller.playbackParams.common.deviceName).toBe('acc_music');
    // Alice's microphone/voice device must stay stock.
    expect(patched.audiod.audioDevice.deviceName).toBe('default');
    // The pipeline strings contain braces; block tracking must not touch them.
    expect(patched.audioclient.controller.playbackParams['TRACK:CACHE'].gstPipeline).toBe('{MEDIA_PIPELINE}');
  });

  it('removes only the exact bluetooth_player feature line', () => {
    const run = overlayRender(fixture('quasar-overlay.cfg'));
    if (!run) return;
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain('"bluetooth_player"');
    expect(run.stdout).toContain('"directive_sequencer"');
  });

  it('fails when the familiar playback device path is missing instead of mounting a half-patch', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-overlay-'));
    const odd = path.join(dir, 'quasar.cfg');
    fs.writeFileSync(
      odd,
      JSON.stringify(
        {
          aliced: { supportedFeatures: ['bluetooth_player'] },
          audioclient: { controller: { playbackParams: { common: { deviceName: 'something-else' } } } },
        },
        null,
        2,
      ),
    );
    const run = overlayRender(odd);
    if (!run) return;
    expect(run.status).not.toBe(0);
  });
});
