import { ACTION_READY_WAIT_MS, connectionManager } from './connection.ts';
import type { StationAdapter } from './adapters/StationAdapter.ts';
import { AccError } from './errors.ts';
import { eventLog } from './events.ts';
import {
  requireZones,
  captureRestorePoint,
  clearRestorePoint,
  commitRestorePoint,
  hasRestorePoint,
  saveRestorePoint,
  restorePointLines,
  syncLedStateFromRing,
  zonesFromCapabilities,
} from './ledControl.ts';
import type { LedZone } from '../shared/types.ts';

/**
 * Animations run on the station itself: the panel uploads a shell script that writes the LED
 * sysfs nodes in a tight loop, so the picture keeps moving even while the SSH channel is busy or
 * has dropped. One animation lives on the device at a time, which is why the state is module level.
 *
 * Because the script outlives the panel, it must restore the ring on every exit (last frame, stop
 * file, TERM/INT) and report its liveness from the device: an in-memory flag alone once said "не
 * запущено", while a leftover loop kept blinking on the station after a restart or a dropped reply.
 */

const ANIMATION_SCRIPT = '/tmp/acc-led-anim.sh';
const ANIMATION_PID = '/tmp/acc-led-anim.pid';
const ANIMATION_STOP = '/tmp/acc-led-anim.stop';
const ANIMATION_RESTORED = '/tmp/acc-led-anim.restored';
const ANIMATION_META = '/tmp/acc-led-anim.meta';

export interface AnimationRequest {
  frames: number[][][];
  fps: number;
  repeat: number;
  loop: boolean;
}

export interface AnimationState {
  running: boolean;
  fps?: number;
  frames?: number;
  repeat?: number;
  loop?: boolean;
  durationMs?: number;
  startedAt?: number;
}

let animationTimer: NodeJS.Timeout | null = null;
let animationToken = 0;
/** Bumped whenever the animation state changes so a slow device probe cannot overwrite a newer start/stop. */
let stateVersion = 0;
let animationState: AnimationState = { running: false };

export function animationStatus(): AnimationState {
  return animationState;
}

/** A probe captured at this revision may update the state only if nothing changed meanwhile. */
export function animationRevision(): number {
  return stateVersion;
}

function setAnimationState(next: AnimationState): void {
  animationState = next;
  stateVersion += 1;
}

function clearAnimationTimer(): void {
  if (animationTimer) clearTimeout(animationTimer);
  animationTimer = null;
}

function isAnimationProcess(pid: string): boolean {
  return /^[0-9]+$/.test(pid) && pid !== '0';
}

function parseMeta(raw: string): Partial<AnimationState> {
  const fields: Record<string, string> = {};
  for (const token of raw.trim().split(/\s+/)) {
    const [key, value] = token.split('=');
    if (key && value != null) fields[key] = value;
  }
  const fps = Number(fields.fps);
  const frames = Number(fields.frames);
  const repeat = Number(fields.repeat);
  const loop = fields.loop === '1' || (Number.isFinite(repeat) && repeat === 0);
  const state: Partial<AnimationState> = { running: true, loop };
  if (Number.isFinite(fps) && fps > 0) state.fps = fps;
  if (Number.isFinite(frames) && frames > 0) state.frames = frames;
  if (Number.isFinite(repeat) && repeat >= 0) state.repeat = repeat;
  if (
    !loop &&
    Number.isFinite(fps) &&
    fps > 0 &&
    Number.isFinite(frames) &&
    frames > 0 &&
    Number.isFinite(repeat) &&
    repeat > 0
  ) {
    state.durationMs = animationDurationMs(frames, fps, repeat);
  }
  return state;
}

/** Reads `ANIM|<pid>|<meta>` written by animationProbeLines(); null when the line is absent. */
export function parseAnimationProbe(output: string): AnimationState | null {
  const line = output
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.startsWith('ANIM|'));
  if (!line) return null;
  const parts = line.split('|');
  const pid = parts[1] ?? '0';
  if (!isAnimationProcess(pid)) return { running: false };
  return { ...parseMeta(parts.slice(2).join('|')), running: true };
}

/** Shell lines that report whether the station is running our animation script right now. */
export function animationProbeLines(): string[] {
  return [
    `APID=$(cat ${ANIMATION_PID} 2>/dev/null)`,
    'if [ -n "$APID" ] && kill -0 "$APID" 2>/dev/null; then',
    `  ACMD=$(tr '\\0' ' ' < /proc/$APID/cmdline 2>/dev/null)`,
    '  case "$ACMD" in',
    `    *acc-led-anim*) echo "ANIM|$APID|$(cat ${ANIMATION_META} 2>/dev/null | tr '\\n' ' ')" ;;`,
    '    *) echo "ANIM|0|" ;;',
    '  esac',
    'else',
    '  echo "ANIM|0|"',
    'fi',
  ];
}

/**
 * Applies a device probe to the in-memory state. A loop started by an earlier panel process (or a
 * launch whose reply was lost with the SSH channel) is adopted instead of being denied; a script
 * that is no longer alive clears the flag and syncs the remembered colours with the ring.
 */
export function applyAnimationProbe(output: string, expectedVersion = stateVersion): AnimationState {
  if (expectedVersion !== stateVersion) return animationState;
  const probe = parseAnimationProbe(output);
  if (!probe) return animationState;
  if (probe.running) {
    if (!animationState.running) setAnimationState(probe);
    return animationState;
  }
  if (animationState.running || animationTimer) {
    clearAnimationTimer();
    setAnimationState({ running: false });
    void syncLedStateFromRing();
  }
  return animationState;
}

async function probeStation(adapter: StationAdapter): Promise<AnimationState> {
  const expected = stateVersion;
  try {
    const result = await adapter.exec(animationProbeLines().join('\n'), { timeoutMs: 6000, maxBytes: 2000 });
    return applyAnimationProbe(result.stdout, expected);
  } catch {
    return animationState;
  }
}

/** Best-effort fresh animation status for routes that decide what to do with the ring. */
export async function refreshAnimationStatus(): Promise<AnimationState> {
  const adapter = connectionManager.getAdapter();
  if (!adapter?.isConnected()) return animationState;
  return probeStation(adapter);
}

/**
 * Stops the script on the station and waits until it is really gone. The script puts the ring back
 * itself (its EXIT trap); the marker tells us whether that happened, so an old script without the
 * trap is restored explicitly from the panel's point instead of relying on a frozen frame.
 */
function stopCommand(): string {
  return [
    `rm -f ${ANIMATION_RESTORED}`,
    `touch ${ANIMATION_STOP}`,
    'is_anim() {',
    '  p="$1"',
    '  [ -n "$p" ] && kill -0 "$p" 2>/dev/null || return 1',
    `  case "$(tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null)" in *acc-led-anim*) return 0 ;; esac`,
    '  return 1',
    '}',
    'i=0',
    'while [ "$i" -lt 40 ]; do',
    `  p=$(cat ${ANIMATION_PID} 2>/dev/null)`,
    '  is_anim "$p" || break',
    '  usleep 100000',
    '  i=$((i+1))',
    'done',
    `p=$(cat ${ANIMATION_PID} 2>/dev/null)`,
    'if is_anim "$p"; then kill "$p" 2>/dev/null; usleep 1200000; fi',
    'if is_anim "$p"; then kill -9 "$p" 2>/dev/null; fi',
    `rm -f ${ANIMATION_PID}`,
    `if [ -f ${ANIMATION_RESTORED} ]; then echo RESTORED=1; else echo RESTORED=0; fi`,
  ].join('\n');
}

export async function stopAnimation(options: { restore?: boolean } = {}): Promise<void> {
  animationToken += 1;
  clearAnimationTimer();
  let adapter = connectionManager.getAdapter();
  if (!adapter?.isConnected()) {
    if (options.restore !== false) {
      throw new AccError(
        'LED_UNAVAILABLE',
        'Колонка недоступна: кольцо не удалось вернуть к прежнему цвету. Проверьте связь и повторите.',
        409,
      );
    }
    // A script on the station can outlive a dropped channel. Callers that are about to paint a
    // solid colour must stop it first, otherwise the loop keeps overwriting the new colour.
    try {
      adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
    } catch {
      throw new AccError(
        'LED_UNAVAILABLE',
        'Не удалось остановить LED-эффект: колонка недоступна. Проверьте связь и повторите.',
        409,
      );
    }
  }
  let output = '';
  try {
    const result = await adapter.exec(stopCommand(), { timeoutMs: 12000, maxBytes: 2000 });
    output = result.stdout;
  } catch {
    // The channel died mid-stop: do not claim the effect is gone; the next probe will tell the truth.
    throw new AccError(
      'LED_UNAVAILABLE',
      options.restore !== false
        ? 'Колонка недоступна: кольцо не удалось вернуть к прежнему цвету. Проверьте связь и повторите.'
        : 'Не удалось остановить LED-эффект: связь со станцией оборвалась. Проверьте связь и повторите.',
      409,
    );
  }
  const scriptRestored = /RESTORED=1/.test(output);
  setAnimationState({ running: false });
  if (options.restore === false) return;
  const zones = zonesFromCapabilities();
  if (!zones.length) return;
  if (scriptRestored) {
    // The script already wrote the colour captured before the effect; remember where the ring is.
    if (hasRestorePoint()) commitRestorePoint();
    else await syncLedStateFromRing();
    return;
  }
  // An older script (or a force-killed one) left its last frame: put the ring back from the panel.
  try {
    await adapter.exec(restorePointLines(zones).join('\n'), { timeoutMs: 8000, maxBytes: 4000 });
    commitRestorePoint();
  } catch {
    // The restore point stays for the next attempt; the ring is still lit by the effect.
  }
}

export function buildAnimationScript(
  frames: number[][][],
  fps: number,
  repeat: number,
  restore: string[],
  zones: LedZone[] = requireZones(),
): string {
  const frameUs = Math.max(1000, Math.round(1_000_000 / fps));
  const loops = repeat <= 0;
  const lines: string[] = [
    '#!/bin/sh',
    `PIDFILE=${ANIMATION_PID}`,
    `STOPFILE=${ANIMATION_STOP}`,
    `RESTORED=${ANIMATION_RESTORED}`,
    `META=${ANIMATION_META}`,
    'rm -f "$STOPFILE" "$RESTORED"',
    `printf 'loop=${loops ? 1 : 0} fps=${fps} frames=${frames.length} repeat=${repeat}\\n' > "$META"`,
    'cleanup() {',
    ...restore.map((line) => `  ${line}`),
    '  touch "$RESTORED"',
    '  if [ "$(cat "$PIDFILE" 2>/dev/null)" = "$$" ]; then rm -f "$PIDFILE"; fi',
    '}',
    "trap 'cleanup' EXIT",
    "trap 'exit 143' TERM",
    "trap 'exit 143' INT",
  ];
  for (const zone of zones) {
    for (const device of [zone.red, zone.green, zone.blue]) {
      lines.push(`printf 'none\\n' > /sys/class/leds/${device}/trigger 2>/dev/null`);
    }
  }
  // The PID file is the readiness marker: it appears only after the traps are armed and the ring
  // is handed to us, so a stop request can never race with a half-started script.
  lines.push('echo $$ > "$PIDFILE"');
  lines.push('play() {');
  frames.forEach((frame) => {
    lines.push('  [ -f "$STOPFILE" ] && return 1');
    zones.forEach((zone, zoneIndex) => {
      const color = frame[zoneIndex % frame.length] ?? [0, 0, 0];
      lines.push(`  printf '%s\\n' ${color[0]} > /sys/class/leds/${zone.red}/brightness`);
      lines.push(`  printf '%s\\n' ${color[1]} > /sys/class/leds/${zone.green}/brightness`);
      lines.push(`  printf '%s\\n' ${color[2]} > /sys/class/leds/${zone.blue}/brightness`);
    });
    lines.push(`  usleep ${frameUs}`);
  });
  lines.push('  return 0', '}');
  if (!loops) {
    lines.push(`i=0`, `while [ "$i" -lt ${repeat} ]; do`, '  play || break', '  i=$((i+1))', 'done');
  } else {
    // The EXIT trap restores the ring after break, so even an old stop leaves no frozen frame.
    lines.push('while :; do', '  play || break', 'done');
  }
  lines.push('exit 0');
  return `${lines.join('\n')}\n`;
}

export function animationDurationMs(frames: number, fps: number, repeat: number): number {
  return Math.round((frames * repeat * 1000) / fps);
}

export async function startAnimation(request: AnimationRequest): Promise<AnimationState> {
  const { frames, fps, loop } = request;
  const repeat = loop ? 0 : Math.max(1, request.repeat);
  const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
  const zones = requireZones();
  const durationMs = animationDurationMs(frames.length, fps, repeat || 1);

  // The ring is the only honest source of the restore point. Stop whatever lives on the station
  // first, so a leftover loop puts the ring back instead of leaving one of its frames as "before".
  await probeStation(adapter);
  if (animationState.running) {
    // The script restores its embedded point on exit; the fallback puts back the saved point and
    // remembers it, so after this the ring is in the state a fresh effect should return to.
    await stopAnimation({ restore: true });
  } else {
    await stopAnimation({ restore: false });
  }
  const point = await captureRestorePoint();
  if (point) {
    clearRestorePoint();
    saveRestorePoint(point);
  }
  const token = ++animationToken;
  // Both finite and endless shows carry the restore lines: an endless show must also put the ring
  // back when its script is stopped on the device instead of freezing on a violet frame.
  const restore = restorePointLines(zones);
  const script = buildAnimationScript(frames, fps, repeat, restore, zones);
  await adapter.writeFile(ANIMATION_SCRIPT, Buffer.from(script, 'utf8'), 0o755);
  const launchScript = [
    `rm -f ${ANIMATION_STOP} ${ANIMATION_RESTORED}`,
    `nohup sh ${ANIMATION_SCRIPT} </dev/null >/tmp/acc-led-anim.log 2>&1 &`,
    'i=0',
    'while [ "$i" -lt 25 ]; do',
    `  p=$(cat ${ANIMATION_PID} 2>/dev/null)`,
    '  if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo "PID=$p"; exit 0; fi',
    '  usleep 100000',
    '  i=$((i+1))',
    'done',
    'echo "PID=0"',
    'exit 1',
  ].join('\n');
  const launch = await adapter.exec(launchScript, { timeoutMs: 8000, maxBytes: 4000 });
  if (launch.code !== 0) {
    throw new AccError(
      'LED_ANIMATION_FAILED',
      launch.stderr.trim() || 'Не удалось запустить анимацию на устройстве',
      502,
    );
  }
  setAnimationState({
    running: true,
    fps,
    frames: frames.length,
    repeat: loop ? undefined : repeat,
    loop,
    durationMs: loop ? undefined : durationMs,
    startedAt: Date.now(),
  });
  if (!loop) {
    animationTimer = setTimeout(() => {
      animationTimer = null;
      if (token === animationToken) setAnimationState({ running: false });
      // The script put the point back on the ring; the local copy must not keep the last frame.
      void syncLedStateFromRing();
    }, durationMs + 1500);
  }
  eventLog.append({
    level: 'info',
    module: 'led',
    operation: 'animation',
    result: 'ok',
    message: loop
      ? `Анимация LED запущена без ограничения времени: ${frames.length} кадров, ${fps} fps`
      : `Анимация LED запущена на устройстве: ${frames.length} кадров, ${fps} fps`,
    details: { fps, frames: frames.length, repeat, loop, durationMs: loop ? 0 : durationMs },
  });
  return animationState;
}

/** Plays the scene once through and returns when the station is done with it. */
export async function playSceneForSeconds(
  frames: number[][][],
  fps: number,
  seconds: number,
): Promise<void> {
  const repeat = Math.max(1, Math.ceil((seconds * fps) / frames.length));
  await startAnimation({ frames, fps, repeat, loop: false });
  await sleep(animationDurationMs(frames.length, fps, repeat));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}
