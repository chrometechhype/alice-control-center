<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ExternalLink, Play, RotateCcw, Snowflake, Trophy } from '@lucide/vue';
import { api } from '@/lib/api';
import { isConnected, store } from '@/lib/store';
import {
  SNOWDOWN_BEST_KEY,
  SNOWDOWN_DURATION_MS,
  SNOWDOWN_FIELD_HEIGHT,
  SNOWDOWN_FIELD_WIDTH,
  createSnowdownState,
  snowdownAccuracy,
  snowdownShoot,
  snowdownStep,
  type SnowdownKind,
  type SnowdownState,
  type SnowdownTarget,
} from '@/lib/snowdown';

/**
 * «Снежный тир» — постоянная мини-игра панели. Ничего не открывается само: игрок заходит в
 * раздел «Снежный тир» и жмёт «Начать игру». Раунд длится 90 секунд, в конце в панели
 * показывается результат с кнопкой «Играть ещё раз», а backend просит Алису объявить финал
 * (не новогоднее поздравление).
 */

interface Burst {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  color: string;
  size: number;
}

interface FloatText {
  x: number;
  y: number;
  life: number;
  maxLife: number;
  text: string;
  color: string;
}

type GamePhase = 'idle' | 'running' | 'finished';

const TRACK_TITLE = 'SNOWDOWN THEME (NOW SHOOT!)';
const TRACK_URL = 'https://www.youtube.com/watch?v=NytHsQ0rfno';

const phase = ref<GamePhase>('idle');
const best = ref(0);
const lastScore = ref(0);
const announcing = ref(false);
const spoken = ref(false);

const hud = reactive({
  score: 0,
  combo: 0,
  bestCombo: 0,
  accuracy: 0,
  timeLeftMs: SNOWDOWN_DURATION_MS,
  shots: 0,
  hits: 0,
});

const canvasRef = ref<HTMLCanvasElement | null>(null);
let ctx: CanvasRenderingContext2D | null = null;
let state: SnowdownState | null = null;
let raf = 0;
let lastFrame = 0;
let resizeObserver: ResizeObserver | null = null;
const bursts: Burst[] = [];
const floats: FloatText[] = [];
let shake = 0;
let cssWidth = 1280;

const rank = computed(() => {
  if (lastScore.value >= 2500) return 'Снежный снайпер';
  if (lastScore.value >= 1500) return 'Метель-мастер';
  if (lastScore.value >= 800) return 'Меткий стрелок';
  if (lastScore.value >= 300) return 'Юный новогодник';
  return 'Разминка у ёлки';
});

function loadBest(): number {
  try {
    const raw = Number(localStorage.getItem(SNOWDOWN_BEST_KEY));
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  } catch {
    return 0;
  }
}

function saveBest(score: number): void {
  try {
    localStorage.setItem(SNOWDOWN_BEST_KEY, String(score));
  } catch {
    // localStorage может быть недоступен
  }
}

function syncHud(): void {
  if (!state) return;
  hud.score = state.score;
  hud.combo = state.combo;
  hud.bestCombo = state.bestCombo;
  hud.accuracy = snowdownAccuracy(state);
  hud.shots = state.shots;
  hud.hits = state.hits;
  hud.timeLeftMs = Math.max(0, state.durationMs - state.elapsedMs);
}

function resizeCanvas(): void {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  cssWidth = Math.max(1, rect.width);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pixelW = Math.round(cssWidth * dpr);
  const pixelH = Math.round(Math.max(1, rect.height) * dpr);
  if (canvas.width !== pixelW || canvas.height !== pixelH) {
    canvas.width = pixelW;
    canvas.height = pixelH;
  }
  ctx = canvas.getContext('2d');
  if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (!state || phase.value !== 'running') draw();
}

/**
 * Музыка раунда играет всегда. Если станция подключена, backend запускает трек на ней
 * (запросы идут строго по очереди, чтобы «стоп» не обогнал ещё не завершившийся «старт»).
 * Пока станция не подтвердила запуск — или если она не подключена/отвалилась — трек играет
 * прямо в браузере. Финал: Алиса говорит вживую на станции; без станции (или не в
 * owner-режиме) в браузере проигрывается записанный голос Алисы.
 */
const TRACK_AUDIO_URL = '/api/new-year/track';
const FINISH_AUDIO_URL = '/api/new-year/game/finish-audio';

interface MusicStartResult {
  playing?: boolean;
  source?: string;
  offsetMs?: number;
  reason?: string;
}

let musicChain: Promise<unknown> = Promise.resolve();
let musicEra = 0;
let browserTrack: HTMLAudioElement | null = null;
let pendingBrowserSeekMs: number | null = null;
let browserFinish: HTMLAudioElement | null = null;

function queueMusic<T>(
  path: string,
  timeoutMs: number,
  body: () => unknown = () => ({}),
): Promise<T | null> {
  const request = (): Promise<T | null> => api.post<T>(path, body(), timeoutMs).catch(() => null);
  const run = musicChain.then(request, request);
  musicChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function applyBrowserSeek(audio: HTMLAudioElement, positionMs: number): void {
  const seconds = Math.max(0, positionMs) / 1000;
  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  const target = duration > 0 ? seconds % duration : seconds;
  try {
    audio.currentTime = target;
    pendingBrowserSeekMs = null;
  } catch {
    // Метка ещё не загружена — применим позицию, когда придут метаданные.
    pendingBrowserSeekMs = positionMs;
  }
}

function ensureBrowserTrack(): HTMLAudioElement {
  if (!browserTrack) {
    const audio = new Audio(TRACK_AUDIO_URL);
    audio.loop = true;
    audio.preload = 'auto';
    audio.addEventListener('loadedmetadata', () => {
      if (browserTrack === audio && pendingBrowserSeekMs != null) {
        applyBrowserSeek(audio, pendingBrowserSeekMs);
      }
    });
    browserTrack = audio;
  }
  return browserTrack;
}

function currentElapsedMs(): number {
  if (!state || phase.value !== 'running') return 0;
  return Math.min(Math.max(0, state.elapsedMs), state.durationMs);
}

function seekBrowserTrack(audio: HTMLAudioElement, positionMs: number): void {
  if (audio.readyState < HTMLMediaElement.HAVE_METADATA) {
    pendingBrowserSeekMs = positionMs;
    return;
  }
  applyBrowserSeek(audio, positionMs);
}

function playBrowserTrack(positionMs?: number): void {
  const audio = ensureBrowserTrack();
  if (positionMs != null) seekBrowserTrack(audio, positionMs);
  if (!audio.paused) return;
  void audio.play().catch(() => undefined);
}

function stopBrowserTrack(): void {
  pendingBrowserSeekMs = null;
  if (!browserTrack) return;
  browserTrack.pause();
  try {
    browserTrack.currentTime = 0;
  } catch {
    // Метка ещё не доступна.
  }
}

function destroyBrowserTrack(): void {
  pendingBrowserSeekMs = null;
  if (!browserTrack) return;
  browserTrack.pause();
  browserTrack.removeAttribute('src');
  browserTrack.load();
  browserTrack = null;
}

function stopBrowserFinish(): void {
  if (!browserFinish) return;
  browserFinish.pause();
  browserFinish = null;
}

function playBrowserFinish(): void {
  stopBrowserFinish();
  const audio = new Audio(FINISH_AUDIO_URL);
  browserFinish = audio;
  audio.addEventListener('ended', () => {
    if (browserFinish === audio) browserFinish = null;
  });
  void audio.play().catch(() => undefined);
}

function requestStationTrack(era: number): void {
  void queueMusic<MusicStartResult>('/new-year/game/music/start', 25_000, () => ({
    elapsedMs: Math.round(currentElapsedMs()),
  })).then((result) => {
    if (era !== musicEra || phase.value !== 'running') return;
    if (result?.playing && isConnected.value) stopBrowserTrack();
  });
}

function startGameMusic(): void {
  const era = (musicEra += 1);
  stopBrowserFinish();
  // Трек стартует сразу из клика игрока, чтобы музыка не ждала ответа станции.
  playBrowserTrack(0);
  if (!isConnected.value) return;
  requestStationTrack(era);
}

function stopGameMusic(): Promise<unknown> {
  musicEra += 1;
  stopBrowserTrack();
  if (!isConnected.value) return Promise.resolve(null);
  return queueMusic('/new-year/game/music/stop', 10_000);
}

function onPageHide(): void {
  // Страница уходит: очередь может не успеть, поэтому шлём keepalive-запрос напрямую.
  try {
    void fetch('/api/new-year/game/music/stop', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  } catch {
    // Страница уже закрыта — трек доиграет свои 90 секунд сам.
  }
}

function startGame(): void {
  cancelAnimationFrame(raf);
  bursts.length = 0;
  floats.length = 0;
  shake = 0;
  spoken.value = false;
  announcing.value = false;
  best.value = loadBest();
  state = createSnowdownState({
    width: SNOWDOWN_FIELD_WIDTH,
    height: SNOWDOWN_FIELD_HEIGHT,
    durationMs: SNOWDOWN_DURATION_MS,
    seed: (Date.now() ^ 0x5a0d0a12) >>> 0,
  });
  lastScore.value = 0;
  phase.value = 'running';
  syncHud();
  lastFrame = performance.now();
  resizeCanvas();
  raf = requestAnimationFrame(frame);
  startGameMusic();
}

function finishGame(): void {
  if (phase.value !== 'running' || !state) return;
  cancelAnimationFrame(raf);
  raf = 0;
  state.elapsedMs = state.durationMs;
  syncHud();
  lastScore.value = state.score;
  if (state.score > best.value) {
    best.value = state.score;
    saveBest(state.score);
  }
  phase.value = 'finished';
  draw();
  void announceFinish(state.score);
}

async function announceFinish(score: number): Promise<void> {
  announcing.value = true;
  // Сначала гасим музыку раунда, чтобы она не спорила с голосом Алисы.
  await stopGameMusic();
  try {
    const result = await api.post<{ spoken?: boolean; reason?: string }>(
      '/new-year/game/finish',
      { score },
      30_000,
    );
    spoken.value = Boolean(result?.spoken);
    if (
      !spoken.value &&
      (result?.reason === 'station-unavailable' || result?.reason === 'owner-only')
    ) {
      // Алиса не может объявить финал вживую — играет записанный финал в браузере.
      playBrowserFinish();
    }
  } catch {
    spoken.value = false;
  } finally {
    announcing.value = false;
  }
}

function frame(ts: number): void {
  if (phase.value !== 'running' || !state) return;
  const dt = Math.max(0, ts - lastFrame);
  lastFrame = ts;
  snowdownStep(state, dt);
  if (state.elapsedMs >= state.durationMs) {
    finishGame();
    return;
  }
  updateEffects(dt);
  draw();
  syncHud();
  raf = requestAnimationFrame(frame);
}

function updateEffects(dt: number): void {
  const step = dt / 16.6667;
  for (let i = bursts.length - 1; i >= 0; i -= 1) {
    const b = bursts[i];
    if (!b) continue;
    b.x += b.vx * step;
    b.y += b.vy * step;
    b.vy += 0.14 * step;
    b.vx *= 0.985;
    b.life -= dt;
    if (b.life <= 0) bursts.splice(i, 1);
  }
  for (let i = floats.length - 1; i >= 0; i -= 1) {
    const f = floats[i];
    if (!f) continue;
    f.y -= 0.85 * step;
    f.life -= dt;
    if (f.life <= 0) floats.splice(i, 1);
  }
  if (shake > 0) shake = Math.max(0, shake - 0.9 * step);
}

function targetColor(kind: SnowdownKind): string {
  switch (kind) {
    case 'gift':
      return '#ff5c7a';
    case 'star':
      return '#ffd45c';
    case 'coal':
      return '#2c3340';
    default:
      return '#bfe4ff';
  }
}

function burstAt(x: number, y: number, kind: SnowdownKind): void {
  const color = targetColor(kind);
  const count = kind === 'coal' ? 10 : 18;
  for (let i = 0; i < count; i += 1) {
    const angle = (Math.PI * 2 * i) / count + Math.random() * 0.6;
    const speed = 1.2 + Math.random() * 3.4;
    bursts.push({
      x,
      y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      life: 420 + Math.random() * 260,
      maxLife: 680,
      color,
      size: 2 + Math.random() * 3.2,
    });
  }
}

function shoot(event: PointerEvent): void {
  if (!state || phase.value !== 'running' || !canvasRef.value) return;
  const rect = canvasRef.value.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const lx = ((event.clientX - rect.left) / rect.width) * SNOWDOWN_FIELD_WIDTH;
  const ly = ((event.clientY - rect.top) / rect.height) * SNOWDOWN_FIELD_HEIGHT;
  const result = snowdownShoot(state, lx, ly);
  if (result.hit && result.kind) {
    burstAt(lx, ly, result.kind);
    const positive = result.points > 0;
    floats.push({
      x: lx,
      y: ly,
      life: 900,
      maxLife: 900,
      text: positive ? `+${result.points}` : `${result.points}`,
      color: positive ? (result.kind === 'star' ? '#ffe08a' : '#ffffff') : '#ff8080',
    });
    if (result.kind === 'coal') {
      shake = 10;
      floats.push({
        x: lx,
        y: ly + 34,
        life: 900,
        maxLife: 900,
        text: 'Уголь! Комбо сброшено',
        color: '#ffb0b0',
      });
    }
    syncHud();
  }
}

function drawCrystal(g: CanvasRenderingContext2D, x: number, y: number, r: number, angle: number): void {
  g.save();
  g.translate(x, y);
  g.rotate(angle);
  g.strokeStyle = '#eaf6ff';
  g.lineWidth = Math.max(2, r * 0.11);
  g.lineCap = 'round';
  g.shadowColor = 'rgba(150, 205, 255, 0.9)';
  g.shadowBlur = 18;
  for (let i = 0; i < 6; i += 1) {
    g.rotate(Math.PI / 3);
    g.beginPath();
    g.moveTo(0, 0);
    g.lineTo(0, -r);
    g.moveTo(0, -r * 0.58);
    g.lineTo(r * 0.28, -r * 0.8);
    g.moveTo(0, -r * 0.58);
    g.lineTo(-r * 0.28, -r * 0.8);
    g.moveTo(0, -r * 0.85);
    g.lineTo(r * 0.2, -r * 1.02);
    g.moveTo(0, -r * 0.85);
    g.lineTo(-r * 0.2, -r * 1.02);
    g.stroke();
  }
  g.shadowBlur = 0;
  g.fillStyle = 'rgba(190, 228, 255, 0.85)';
  g.beginPath();
  g.arc(0, 0, r * 0.16, 0, Math.PI * 2);
  g.fill();
  g.restore();
}

function drawGift(g: CanvasRenderingContext2D, x: number, y: number, r: number, wobble: number): void {
  g.save();
  g.translate(x, y);
  g.rotate(Math.sin(wobble) * 0.12);
  g.shadowColor = 'rgba(255, 92, 122, 0.75)';
  g.shadowBlur = 18;
  const half = r * 0.82;
  g.fillStyle = '#ff5c7a';
  g.beginPath();
  g.roundRect(-half, -half * 0.7, half * 2, half * 1.6, r * 0.18);
  g.fill();
  g.shadowBlur = 0;
  g.fillStyle = '#ffd45c';
  g.fillRect(-r * 0.15, -half * 0.7, r * 0.3, half * 1.6);
  g.fillStyle = '#ffe08a';
  g.beginPath();
  g.ellipse(-r * 0.28, -half * 0.88, r * 0.3, r * 0.18, -0.5, 0, Math.PI * 2);
  g.ellipse(r * 0.28, -half * 0.88, r * 0.3, r * 0.18, 0.5, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = '#ffd45c';
  g.beginPath();
  g.roundRect(-half, -half * 0.98, half * 2, half * 0.36, r * 0.12);
  g.fill();
  g.restore();
}

function drawStar(g: CanvasRenderingContext2D, x: number, y: number, r: number, wobble: number): void {
  g.save();
  g.translate(x, y);
  g.rotate(Math.sin(wobble) * 0.3);
  g.shadowColor = 'rgba(255, 212, 92, 0.95)';
  g.shadowBlur = 24;
  g.fillStyle = '#ffd45c';
  g.beginPath();
  for (let i = 0; i < 10; i += 1) {
    const radius = i % 2 === 0 ? r : r * 0.45;
    const a = (Math.PI / 5) * i - Math.PI / 2;
    const px = Math.cos(a) * radius;
    const py = Math.sin(a) * radius;
    if (i === 0) g.moveTo(px, py);
    else g.lineTo(px, py);
  }
  g.closePath();
  g.fill();
  g.shadowBlur = 0;
  g.fillStyle = 'rgba(255, 255, 255, 0.75)';
  g.beginPath();
  g.arc(-r * 0.2, -r * 0.22, r * 0.12, 0, Math.PI * 2);
  g.fill();
  g.restore();
}

function drawCoal(g: CanvasRenderingContext2D, x: number, y: number, r: number, wobble: number): void {
  g.save();
  g.translate(x, y);
  g.rotate(Math.sin(wobble) * 0.15);
  g.shadowColor = 'rgba(0, 0, 0, 0.6)';
  g.shadowBlur = 10;
  g.fillStyle = '#2c3340';
  g.beginPath();
  const points = [
    [-0.85, 0.15],
    [-0.55, -0.55],
    [0.05, -0.78],
    [0.62, -0.42],
    [0.86, 0.18],
    [0.42, 0.66],
    [-0.32, 0.7],
  ] as const;
  points.forEach(([px, py], index) => {
    if (index === 0) g.moveTo(px * r, py * r);
    else g.lineTo(px * r, py * r);
  });
  g.closePath();
  g.fill();
  g.shadowBlur = 0;
  g.strokeStyle = 'rgba(120, 140, 170, 0.55)';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(-r * 0.4, -r * 0.25);
  g.lineTo(r * 0.1, 0.05 * r);
  g.lineTo(r * 0.45, -r * 0.28);
  g.moveTo(-r * 0.1, r * 0.1);
  g.lineTo(-r * 0.3, r * 0.5);
  g.stroke();
  g.restore();
}

function drawTarget(g: CanvasRenderingContext2D, target: SnowdownTarget, elapsed: number): void {
  const age = elapsed - target.bornAt;
  const remain = target.ttl - age;
  const fadeIn = Math.min(1, age / 220);
  const fadeOut = Math.min(1, remain / 600);
  const alpha = Math.max(0, Math.min(fadeIn, fadeOut));
  if (alpha <= 0) return;
  g.save();
  g.globalAlpha = alpha;
  const pulse = 1 + Math.sin(target.wobble * 1.6) * 0.04;
  const r = target.radius * pulse;
  switch (target.kind) {
    case 'gift':
      drawGift(g, target.x, target.y, r, target.wobble);
      break;
    case 'star':
      drawStar(g, target.x, target.y, r, target.wobble);
      break;
    case 'coal':
      drawCoal(g, target.x, target.y, r, target.wobble);
      break;
    default:
      drawCrystal(g, target.x, target.y, r, target.wobble * 0.35);
      break;
  }
  g.restore();
}

function drawBackground(g: CanvasRenderingContext2D, elapsed: number): void {
  const gradient = g.createRadialGradient(
    SNOWDOWN_FIELD_WIDTH * 0.5,
    SNOWDOWN_FIELD_HEIGHT * 0.32,
    40,
    SNOWDOWN_FIELD_WIDTH * 0.5,
    SNOWDOWN_FIELD_HEIGHT * 0.5,
    SNOWDOWN_FIELD_WIDTH * 0.75,
  );
  gradient.addColorStop(0, '#16305c');
  gradient.addColorStop(0.55, '#0c1c3a');
  gradient.addColorStop(1, '#060d1d');
  g.fillStyle = gradient;
  g.fillRect(0, 0, SNOWDOWN_FIELD_WIDTH, SNOWDOWN_FIELD_HEIGHT);

  g.fillStyle = 'rgba(120, 165, 225, 0.12)';
  g.beginPath();
  g.moveTo(0, SNOWDOWN_FIELD_HEIGHT);
  g.quadraticCurveTo(SNOWDOWN_FIELD_WIDTH * 0.22, SNOWDOWN_FIELD_HEIGHT * 0.7, SNOWDOWN_FIELD_WIDTH * 0.48, SNOWDOWN_FIELD_HEIGHT * 0.86);
  g.quadraticCurveTo(SNOWDOWN_FIELD_WIDTH * 0.75, SNOWDOWN_FIELD_HEIGHT * 0.66, SNOWDOWN_FIELD_WIDTH, SNOWDOWN_FIELD_HEIGHT * 0.84);
  g.lineTo(SNOWDOWN_FIELD_WIDTH, SNOWDOWN_FIELD_HEIGHT);
  g.closePath();
  g.fill();

  for (let i = 0; i < 70; i += 1) {
    const seedX = (i * 197.3 + 41) % SNOWDOWN_FIELD_WIDTH;
    const speed = 18 + (i % 7) * 9;
    const y = ((i * 83.7 + (elapsed / 1000) * speed) % (SNOWDOWN_FIELD_HEIGHT + 40)) - 20;
    const x = seedX + Math.sin(elapsed / 1400 + i) * 18;
    const radius = 1.2 + (i % 4) * 0.7;
    g.fillStyle = `rgba(225, 240, 255, ${0.2 + (i % 5) * 0.1})`;
    g.beginPath();
    g.arc(x, y, radius, 0, Math.PI * 2);
    g.fill();
  }
}

function draw(): void {
  const canvas = canvasRef.value;
  const g = ctx;
  if (!canvas || !g) return;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(1, rect.width);
  const cssH = Math.max(1, rect.height);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const scaleX = (cssW * dpr) / SNOWDOWN_FIELD_WIDTH;
  const scaleY = (cssH * dpr) / SNOWDOWN_FIELD_HEIGHT;
  // Cover the canvas without distorting the field: keep the 16:9 logical space letterboxed.
  const scale = Math.max(scaleX, scaleY);
  const offsetX = (cssW * dpr - SNOWDOWN_FIELD_WIDTH * scale) / 2;
  const offsetY = (cssH * dpr - SNOWDOWN_FIELD_HEIGHT * scale) / 2;
  g.save();
  g.setTransform(scale, 0, 0, scale, offsetX, offsetY);
  const jitterX = shake > 0 ? (Math.random() - 0.5) * shake : 0;
  const jitterY = shake > 0 ? (Math.random() - 0.5) * shake : 0;
  g.translate(jitterX, jitterY);
  const elapsed = state?.elapsedMs ?? 0;
  drawBackground(g, elapsed);
  if (state) {
    for (const target of state.targets) drawTarget(g, target, state.elapsedMs);
  }
  for (const b of bursts) {
    g.globalAlpha = Math.max(0, b.life / b.maxLife);
    g.fillStyle = b.color;
    g.beginPath();
    g.arc(b.x, b.y, b.size, 0, Math.PI * 2);
    g.fill();
  }
  g.globalAlpha = 1;
  g.textAlign = 'center';
  g.font = '700 30px "Inter Variable", Inter, system-ui, sans-serif';
  for (const f of floats) {
    g.globalAlpha = Math.min(1, f.life / (f.maxLife * 0.5));
    g.fillStyle = f.color;
    g.fillText(f.text, f.x, f.y);
  }
  g.globalAlpha = 1;
  g.restore();
}

function onPointerDown(event: PointerEvent): void {
  event.preventDefault();
  shoot(event);
}

function formatClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatScore(value: number): string {
  return value.toLocaleString('ru-RU');
}

watch(canvasRef, (canvas) => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (canvas) {
    resizeCanvas();
    resizeObserver = new ResizeObserver(() => resizeCanvas());
    resizeObserver.observe(canvas);
  }
}, { flush: 'post' });

watch(
  // connectedAt меняется и при тихом восстановлении канала, когда state остаётся «connected».
  () => `${isConnected.value}:${store.status.connectedAt ?? 0}`,
  () => {
    if (phase.value !== 'running') return;
    const connected = isConnected.value;
    // Любой обрыв или возврат станции — новая попытка: старые ответы больше не трогают звук.
    const era = (musicEra += 1);
    // Браузер подхватывает трек с текущей позиции раунда и звучит, пока станция не подтвердит старт.
    playBrowserTrack(currentElapsedMs());
    if (connected) requestStationTrack(era);
  },
);

onMounted(() => {
  best.value = loadBest();
  window.addEventListener('pagehide', onPageHide);
});

onBeforeUnmount(() => {
  window.removeEventListener('pagehide', onPageHide);
  cancelAnimationFrame(raf);
  resizeObserver?.disconnect();
  void stopGameMusic();
  destroyBrowserTrack();
  stopBrowserFinish();
});
</script>

<template>
  <div class="snowdown">
    <div class="snowdown__stage">
      <canvas ref="canvasRef" class="snowdown__canvas" @pointerdown="onPointerDown" />

      <div v-if="phase === 'running'" class="snowdown__hud">
        <div class="snowdown__top">
          <div class="ny-pill ny-pill--brand">
            <Snowflake :size="16" />
            <span>Снежный тир</span>
          </div>
          <div class="snowdown__track">
            <span class="snowdown__track-dot" />
            <span class="snowdown__track-title">{{ TRACK_TITLE }}</span>
            <a :href="TRACK_URL" target="_blank" rel="noopener" class="snowdown__track-link" aria-label="Открыть трек на YouTube">
              <ExternalLink :size="14" />
            </a>
          </div>
          <div class="ny-pill ny-pill--clock">{{ formatClock(hud.timeLeftMs) }}</div>
        </div>

        <div class="snowdown__stats">
          <div class="ny-stat ny-stat--score">
            <span class="ny-stat__label">Счёт</span>
            <span class="ny-stat__value">{{ formatScore(hud.score) }}</span>
          </div>
          <div class="ny-stat" :class="{ 'ny-stat--hot': hud.combo >= 5 }">
            <span class="ny-stat__label">Комбо</span>
            <span class="ny-stat__value">×{{ hud.combo }}</span>
          </div>
          <div class="ny-stat">
            <span class="ny-stat__label">Точность</span>
            <span class="ny-stat__value">{{ hud.accuracy }}%</span>
          </div>
          <div class="ny-stat ny-stat--best">
            <span class="ny-stat__label">Рекорд</span>
            <span class="ny-stat__value">{{ formatScore(best) }}</span>
          </div>
        </div>

        <div class="snowdown__legend">
          <span class="ny-legend"><i class="ny-dot ny-dot--snowflake" />Снежинка +10</span>
          <span class="ny-legend"><i class="ny-dot ny-dot--gift" />Подарок +25</span>
          <span class="ny-legend"><i class="ny-dot ny-dot--star" />Звезда +50</span>
          <span class="ny-legend"><i class="ny-dot ny-dot--coal" />Уголь −15</span>
        </div>
      </div>

      <div v-if="phase === 'idle'" class="snowdown__overlay">
        <div class="snowdown__card">
          <div class="snowdown__badge"><Snowflake :size="32" /></div>
          <p class="snowdown__eyebrow">Новогодняя мини-игра</p>
          <h2 class="snowdown__title">Снежный тир</h2>
          <p class="snowdown__sub">
            90 секунд на меткость: лови снежинки, подарки и звёзды, не попадайся на уголь.
            Каждые пять точных попаданий подряд повышают множитель комбо.
          </p>
          <div class="snowdown__rules">
            <span><i class="ny-dot ny-dot--snowflake" />Снежинка +10</span>
            <span><i class="ny-dot ny-dot--gift" />Подарок +25</span>
            <span><i class="ny-dot ny-dot--star" />Звезда +50</span>
            <span><i class="ny-dot ny-dot--coal" />Уголь −15</span>
          </div>
          <button type="button" class="btn btn--primary btn--lg snowdown__cta" @click="startGame">
            <Play :size="18" />
            Начать игру
          </button>
          <p class="snowdown__hint">
            Рекорд: <strong>{{ formatScore(best) }}</strong> · В конце раунда Алиса объявит финал
          </p>
        </div>
      </div>

      <div v-if="phase === 'finished'" class="snowdown__overlay">
        <div class="snowdown__card">
          <div class="snowdown__badge snowdown__badge--gold"><Trophy :size="32" /></div>
          <p class="snowdown__eyebrow">Раунд завершён</p>
          <h2 class="snowdown__title">Время вышло!</h2>
          <p class="snowdown__sub">
            {{
              announcing
                ? 'Алиса объявляет финал на станции…'
                : spoken
                  ? 'Алиса объявила финал на станции. Спасибо за игру!'
                  : 'Снежный тир завершён. Спасибо за игру!'
            }}
          </p>
          <div class="snowdown__score">
            <span>{{ formatScore(lastScore) }}</span>
            <small>{{ rank }}</small>
          </div>
          <div class="snowdown__grid">
            <div>
              <span>Лучшее комбо</span>
              <strong>×{{ hud.bestCombo }}</strong>
            </div>
            <div>
              <span>Точность</span>
              <strong>{{ hud.accuracy }}%</strong>
            </div>
            <div>
              <span>Попаданий</span>
              <strong>{{ hud.hits }} / {{ hud.shots }}</strong>
            </div>
            <div>
              <span>Рекорд</span>
              <strong>{{ formatScore(best) }}</strong>
            </div>
          </div>
          <button type="button" class="btn btn--primary btn--lg snowdown__cta" @click="startGame">
            <RotateCcw :size="18" />
            Играть ещё раз
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.snowdown {
  width: 100%;
}

.snowdown__stage {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 9;
  min-height: 320px;
  max-height: calc(100vh - 190px);
  border-radius: var(--radius-lg, 24px);
  overflow: hidden;
  background: #081224;
  border: 1px solid var(--line, rgba(140, 180, 240, 0.25));
  box-shadow: 0 30px 70px -34px rgba(4, 10, 26, 0.85);
  user-select: none;
}

.snowdown__canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  cursor: crosshair;
  touch-action: none;
}

.snowdown__hud {
  position: absolute;
  inset: 0;
  padding: 16px clamp(12px, 2.5vw, 28px);
  display: flex;
  flex-direction: column;
  gap: 12px;
  pointer-events: none;
  color: #eaf3ff;
}

.snowdown__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.ny-pill {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 13px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 700;
  background: rgba(12, 26, 54, 0.78);
  border: 1px solid rgba(140, 190, 255, 0.28);
  box-shadow: 0 10px 30px -14px rgba(0, 0, 0, 0.8);
  backdrop-filter: blur(8px);
}

.ny-pill--brand {
  color: #cfe6ff;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  font-size: 12px;
}

.ny-pill--clock {
  font-family: var(--font-mono, 'JetBrains Mono', monospace);
  font-size: 18px;
  font-variant-numeric: tabular-nums;
  color: #ffffff;
  min-width: 82px;
  justify-content: center;
}

.snowdown__track {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  background: rgba(8, 18, 38, 0.66);
  border: 1px solid rgba(140, 190, 255, 0.18);
  max-width: min(100%, 400px);
  font-size: 12px;
  color: #b9d4f5;
}

.snowdown__track-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #7de2a8;
  box-shadow: 0 0 10px #7de2a8;
  flex: none;
  animation: ny-pulse 1.1s ease-in-out infinite;
}

.snowdown__track-title {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.snowdown__track-link {
  color: #9fc4f2;
  display: inline-flex;
  pointer-events: auto;
}

.snowdown__stats {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}

.ny-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 112px;
  padding: 9px 15px;
  border-radius: 15px;
  background: rgba(9, 20, 44, 0.72);
  border: 1px solid rgba(130, 180, 245, 0.22);
  backdrop-filter: blur(8px);
}

.ny-stat__label {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: #8fb0d8;
}

.ny-stat__value {
  font-size: 23px;
  font-weight: 800;
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
  color: #ffffff;
}

.ny-stat--score .ny-stat__value {
  color: #ffe08a;
}

.ny-stat--hot {
  border-color: rgba(255, 196, 90, 0.65);
  box-shadow: 0 0 24px -6px rgba(255, 190, 80, 0.55);
}

.ny-stat--hot .ny-stat__value {
  color: #ffd45c;
}

.ny-stat--best {
  margin-left: auto;
}

.snowdown__legend {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: #a9c4e6;
  margin-top: auto;
  padding-bottom: 2px;
}

.ny-legend {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.ny-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  display: inline-block;
}

.ny-dot--snowflake {
  background: #bfe4ff;
  box-shadow: 0 0 8px #bfe4ff;
}

.ny-dot--gift {
  background: #ff5c7a;
  box-shadow: 0 0 8px #ff5c7a;
}

.ny-dot--star {
  background: #ffd45c;
  box-shadow: 0 0 8px #ffd45c;
}

.ny-dot--coal {
  background: #3c4658;
  border: 1px solid #6b7a92;
}

.snowdown__overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background:
    radial-gradient(circle at 50% 20%, rgba(50, 100, 180, 0.45), transparent 60%),
    rgba(4, 9, 20, 0.86);
  backdrop-filter: blur(8px);
  overflow-y: auto;
  color: #eaf3ff;
  user-select: text;
}

.snowdown__card {
  width: min(540px, 100%);
  padding: 26px 26px 22px;
  border-radius: 26px;
  text-align: center;
  background: linear-gradient(165deg, rgba(22, 44, 86, 0.95), rgba(9, 18, 40, 0.97));
  border: 1px solid rgba(150, 195, 255, 0.3);
  box-shadow: 0 30px 70px -30px rgba(0, 0, 0, 0.9), inset 0 1px 0 rgba(255, 255, 255, 0.08);
}

.snowdown__badge {
  width: 62px;
  height: 62px;
  margin: 0 auto 12px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  color: #bfe4ff;
  background: radial-gradient(circle at 35% 30%, rgba(160, 210, 255, 0.35), rgba(120, 175, 255, 0.08));
  border: 1px solid rgba(160, 210, 255, 0.4);
  box-shadow: 0 0 34px -8px rgba(130, 190, 255, 0.6);
}

.snowdown__badge--gold {
  color: #ffd45c;
  background: radial-gradient(circle at 35% 30%, rgba(255, 212, 92, 0.35), rgba(255, 212, 92, 0.08));
  border-color: rgba(255, 212, 92, 0.4);
  box-shadow: 0 0 34px -8px rgba(255, 200, 90, 0.55);
}

.snowdown__eyebrow {
  margin: 0 0 4px;
  font-size: 11.5px;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: #8fb0d8;
}

.snowdown__title {
  margin: 0 0 8px;
  font-size: clamp(26px, 4.5vw, 36px);
  font-weight: 800;
  letter-spacing: -0.02em;
  color: #ffffff;
  text-shadow: 0 0 28px rgba(140, 195, 255, 0.45);
}

.snowdown__sub {
  margin: 0 auto 14px;
  max-width: 430px;
  font-size: 13.5px;
  line-height: 1.5;
  color: #b9d0ee;
}

.snowdown__rules {
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  margin-bottom: 18px;
  font-size: 12.5px;
  color: #cfe0f5;
}

.snowdown__rules span {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.snowdown__score {
  display: flex;
  align-items: baseline;
  justify-content: center;
  gap: 10px;
  padding: 12px 16px;
  margin-bottom: 12px;
  border-radius: 16px;
  background: rgba(6, 14, 32, 0.7);
  border: 1px solid rgba(140, 190, 255, 0.22);
  color: #ffe08a;
}

.snowdown__score span {
  font-size: 32px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.snowdown__score small {
  font-size: 12.5px;
  color: #b9d0ee;
}

.snowdown__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin-bottom: 16px;
}

.snowdown__grid > div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 11px;
  border-radius: 13px;
  background: rgba(10, 22, 48, 0.66);
  border: 1px solid rgba(130, 180, 245, 0.16);
}

.snowdown__grid span {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: #8fb0d8;
}

.snowdown__grid strong {
  font-size: 16px;
  font-weight: 700;
  color: #eaf3ff;
  font-variant-numeric: tabular-nums;
}

.snowdown__cta {
  width: 100%;
  justify-content: center;
}

.snowdown__hint {
  margin: 12px 0 0;
  font-size: 12px;
  color: #8fb0d8;
}

.snowdown__hint strong {
  color: #eaf3ff;
}

@keyframes ny-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.8);
  }
}

@media (max-width: 640px) {
  .snowdown__stage {
    aspect-ratio: 4 / 5;
  }

  .ny-stat {
    min-width: 84px;
    padding: 7px 10px;
  }

  .ny-stat__value {
    font-size: 18px;
  }

  .snowdown__legend {
    gap: 8px;
    font-size: 11px;
  }

  .snowdown__track {
    display: none;
  }
}
</style>
