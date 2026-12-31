<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue';
import { Sparkles, X } from '@lucide/vue';
import {
  PANEL_GREETING_KICKER,
  PANEL_GREETING_SIGNATURE,
  PANEL_GREETING_TEXT,
  PANEL_GREETING_TITLE,
  PINATA_HITS_TO_BREAK,
  finishPinata,
  pinataBroken,
  pinataHit,
  pinataStorageKey,
  pinataVisible,
  readPinataState,
  writePinataState,
  type PinataState,
} from '@/lib/newYearPinata';

interface ConfettiPiece {
  id: number;
  dx: number;
  dy: number;
  rot: number;
  color: string;
  size: number;
  round: boolean;
}

interface FallingPiece {
  left: number;
  delay: number;
  duration: number;
  size: number;
  color: string;
  round: boolean;
  spin: number;
}

const PIECE_COLORS = ['#ff4f9a', '#ffd23f', '#2ec4e6', '#8b5cf6', '#ff8a3d', '#3ddc97'];
const HITS_TARGET = PINATA_HITS_TO_BREAK;

function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

const storageKey = pinataStorageKey(new Date());
const state = ref<PinataState>(readPinataState(browserStorage(), storageKey));
const pieces = ref<ConfettiPiece[]>([]);
const hitPulse = ref(0);
let pieceId = 0;
const timers = new Set<number>();

const widgetVisible = computed(() => pinataVisible(state.value));
const dialogOpen = computed(() => pinataBroken(state.value));

const rewardConfetti: FallingPiece[] = Array.from({ length: 34 }, (_, index) => ({
  left: (index * 37 + 11) % 100,
  delay: ((index * 7) % 13) * 0.11,
  duration: 2.2 + ((index * 3) % 7) * 0.22,
  size: 7 + ((index * 5) % 4) * 2,
  color: PIECE_COLORS[index % PIECE_COLORS.length] ?? '#ffd23f',
  round: index % 3 === 0,
  spin: 360 + ((index * 53) % 540),
}));

function persist(next: PinataState): void {
  state.value = next;
  writePinataState(browserStorage(), storageKey, next);
}

function randomBurst(count: number, spreadX: number, spreadY: number): void {
  const created: ConfettiPiece[] = [];
  for (let index = 0; index < count; index += 1) {
    created.push({
      id: pieceId,
      dx: (Math.random() - 0.5) * spreadX * 2,
      dy: -Math.random() * spreadY - 10,
      rot: (Math.random() - 0.5) * 520,
      color: PIECE_COLORS[pieceId % PIECE_COLORS.length] ?? '#ffd23f',
      size: 5 + Math.round(Math.random() * 5),
      round: pieceId % 3 === 0,
    });
    pieceId += 1;
  }
  pieces.value = [...pieces.value, ...created];
  const ids = new Set(created.map((piece) => piece.id));
  const timer = window.setTimeout(() => {
    pieces.value = pieces.value.filter((piece) => !ids.has(piece.id));
    timers.delete(timer);
  }, 900);
  timers.add(timer);
}

function pieceStyle(piece: ConfettiPiece): Record<string, string> {
  return {
    '--dx': `${piece.dx.toFixed(1)}px`,
    '--dy': `${piece.dy.toFixed(1)}px`,
    '--rot': `${piece.rot.toFixed(1)}deg`,
    '--piece-color': piece.color,
    '--piece-size': `${piece.size}px`,
    borderRadius: piece.round ? '50%' : '2px',
  };
}

function rewardPieceStyle(piece: FallingPiece): Record<string, string> {
  return {
    left: `${piece.left}%`,
    width: `${piece.size}px`,
    height: `${piece.round ? piece.size : piece.size * 1.7}px`,
    background: piece.color,
    borderRadius: piece.round ? '50%' : '2px',
    animationDelay: `${piece.delay.toFixed(2)}s`,
    animationDuration: `${piece.duration.toFixed(2)}s`,
    '--spin': `${piece.spin}deg`,
  };
}

function onHit(): void {
  if (!widgetVisible.value) return;
  hitPulse.value += 1;
  randomBurst(9, 46, 56);
  const next = pinataHit(state.value);
  persist(next);
  if (next.hits >= HITS_TARGET) {
    randomBurst(28, 110, 120);
  }
}

function closeReward(): void {
  persist(finishPinata(state.value));
}

onUnmounted(() => {
  for (const timer of timers) window.clearTimeout(timer);
  timers.clear();
});
</script>

<template>
  <Teleport to="body">
    <button
      v-if="widgetVisible"
      type="button"
      class="pinata"
      :aria-label="`Пиньята: нажмите, чтобы разбить (${state.hits} из ${HITS_TARGET})`"
      @click="onHit"
    >
      <span class="pinata__stage">
        <span
          :key="hitPulse"
          class="pinata__star"
          :class="{ 'pinata__star--hit': hitPulse > 0 }"
        >
          <svg class="pinata__art" viewBox="0 0 160 184" aria-hidden="true">
            <g fill="none" stroke-linecap="round">
              <path d="M50 132 44 170" stroke="#ff8a3d" stroke-width="6" />
              <path d="M65 127 62 160" stroke="#3ddc97" stroke-width="5" />
              <path d="M80 118 80 178" stroke="#ffd23f" stroke-width="6" />
              <path d="M95 127 98 160" stroke="#2ec4e6" stroke-width="5" />
              <path d="M110 132 116 170" stroke="#ff4f9a" stroke-width="6" />
              <circle cx="43.5" cy="172" r="4" fill="#ff8a3d" stroke="none" />
              <circle cx="61.5" cy="162" r="3.2" fill="#3ddc97" stroke="none" />
              <circle cx="80" cy="180" r="4" fill="#ffd23f" stroke="none" />
              <circle cx="98.5" cy="162" r="3.2" fill="#2ec4e6" stroke="none" />
              <circle cx="116.5" cy="172" r="4" fill="#ff4f9a" stroke="none" />
            </g>
            <polygon
              points="80,10 94.3,48.3 133.2,35.6 112.2,70.7 146.3,93.1 105.8,98.6 109.5,139.3 80,111 50.5,139.3 54.2,98.6 13.7,93.1 47.8,70.7 26.8,35.6 65.7,48.3"
              fill="#ff4f9a"
            />
            <polygon
              points="80,23 91.7,53.7 123,43.7 106.3,72 133.6,90.2 101.1,94.8 103.9,127.6 80,105 56.1,127.6 58.9,94.8 26.4,90.2 53.7,72 37,43.7 68.3,53.7"
              fill="#ffd23f"
            />
            <polygon
              points="80,36 89.1,59.1 112.8,51.8 100.5,73.3 120.9,87.3 96.4,91.1 98.2,115.8 80,99 61.8,115.8 63.6,91.1 39.1,87.3 59.5,73.3 47.2,51.8 70.9,59.1"
              fill="#2ec4e6"
            />
            <polygon
              points="80,49 86.1,65.4 102.7,59.9 93.6,74.9 108.3,84.5 90.9,86.7 92.6,104.1 80,92 67.4,104.1 69.1,86.7 51.7,84.5 66.4,74.9 57.3,59.9 73.9,65.4"
              fill="#8b5cf6"
            />
            <polygon
              points="80,10 94.3,48.3 133.2,35.6 112.2,70.7 146.3,93.1 105.8,98.6 109.5,139.3 80,111 50.5,139.3 54.2,98.6 13.7,93.1 47.8,70.7 26.8,35.6 65.7,48.3"
              fill="none"
              stroke="#ffffff"
              stroke-opacity="0.45"
              stroke-width="1.6"
              stroke-dasharray="2 5"
              stroke-linejoin="round"
            />
            <circle cx="80" cy="78" r="15" fill="#ffffff" />
            <polygon
              points="80,68 82.6,75 90,75 84,79.4 86.4,86.6 80,82.2 73.6,86.6 76,79.4 70,75 77.4,75"
              fill="#ff8a3d"
            />
          </svg>
        </span>
        <span
          v-for="piece in pieces"
          :key="piece.id"
          class="pinata__piece"
          :style="pieceStyle(piece)"
          aria-hidden="true"
        />
      </span>
      <span class="pinata__label">
        <Sparkles :size="12" />
        Тыкни в пиньяту! {{ state.hits }}/{{ HITS_TARGET }}
      </span>
      <span class="pinata__pips" aria-hidden="true">
        <i
          v-for="index in HITS_TARGET"
          :key="index"
          class="pinata__pip"
          :class="{ 'pinata__pip--on': index <= state.hits }"
        />
      </span>
    </button>

    <div
      v-if="dialogOpen"
      class="pinata-reward"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pinata-reward-title"
    >
      <div class="pinata-reward__confetti" aria-hidden="true">
        <span
          v-for="(piece, index) in rewardConfetti"
          :key="index"
          class="pinata-reward__piece"
          :style="rewardPieceStyle(piece)"
        />
      </div>
      <div class="pinata-reward__card">
        <button
          type="button"
          class="pinata-reward__close"
          aria-label="Закрыть поздравление"
          @click="closeReward"
        >
          <X :size="16" />
        </button>
        <span class="pinata-reward__icon" aria-hidden="true">
          <Sparkles :size="24" />
        </span>
        <span class="pinata-reward__kicker">{{ PANEL_GREETING_KICKER }}</span>
        <h2 id="pinata-reward-title">{{ PANEL_GREETING_TITLE }}</h2>
        <p class="pinata-reward__text">{{ PANEL_GREETING_TEXT }}</p>
        <span class="pinata-reward__sign">{{ PANEL_GREETING_SIGNATURE }}</span>
        <button type="button" class="btn btn--primary btn--lg pinata-reward__btn" @click="closeReward">
          <Sparkles :size="16" />
          Спасибо!
        </button>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.pinata {
  position: fixed;
  right: 22px;
  bottom: 20px;
  z-index: 60;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 142px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text);
  font: inherit;
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
  user-select: none;
}

.pinata__stage {
  position: relative;
  display: grid;
  place-items: center;
  width: 132px;
  height: 136px;
  filter: drop-shadow(0 14px 18px rgba(10, 16, 30, 0.28));
}

.pinata__star {
  display: block;
  width: 118px;
  height: 136px;
  animation: pinata-bob 3.4s ease-in-out infinite;
  transform-origin: 50% 12%;
  will-change: transform;
}

.pinata__star--hit {
  animation: pinata-shake 0.24s ease, pinata-bob 3.4s ease-in-out 0.24s infinite;
}

.pinata__art {
  display: block;
  width: 100%;
  height: 100%;
}

.pinata__piece {
  position: absolute;
  top: 45%;
  left: 50%;
  width: var(--piece-size);
  height: var(--piece-size);
  background: var(--piece-color);
  pointer-events: none;
  animation: pinata-piece 0.8s cubic-bezier(0.15, 0.7, 0.3, 1) forwards;
  will-change: transform, opacity;
}

.pinata__label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--primary) 30%, var(--line));
  background: color-mix(in srgb, var(--surface) 94%, transparent);
  color: var(--text-soft);
  font-size: 11px;
  font-weight: 700;
  line-height: 1.2;
  white-space: nowrap;
  box-shadow: var(--shadow-sm);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}

.pinata__pips {
  display: inline-flex;
  gap: 4px;
}

.pinata__pip {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--line) 80%, transparent);
  transition: background 0.15s ease, transform 0.15s ease;
}

.pinata__pip--on {
  background: var(--primary);
  transform: scale(1.15);
}

.pinata-reward {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: grid;
  place-items: center;
  padding: max(18px, var(--safe-top)) 18px max(18px, var(--safe-bottom));
  background: color-mix(in srgb, var(--bg) 66%, rgba(6, 9, 15, 0.7));
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  animation: pinata-fade 0.18s ease;
}

.pinata-reward__confetti {
  position: absolute;
  inset: 0;
  overflow: hidden;
  pointer-events: none;
}

.pinata-reward__piece {
  position: absolute;
  top: -24px;
  display: block;
  animation-name: pinata-fall;
  animation-timing-function: linear;
  animation-fill-mode: both;
  will-change: transform, opacity;
}

.pinata-reward__card {
  position: relative;
  width: 100%;
  max-width: 470px;
  max-height: min(90vh, 640px);
  overflow: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 28px 26px 22px;
  border-radius: 26px;
  border: 1px solid color-mix(in srgb, var(--primary) 34%, var(--line));
  background:
    radial-gradient(420px 200px at 50% -10%, color-mix(in srgb, var(--primary) 18%, transparent), transparent 70%),
    var(--surface);
  box-shadow: var(--shadow-lg);
  text-align: center;
  animation: pinata-pop 0.24s cubic-bezier(0.2, 0.9, 0.3, 1.15);
}

.pinata-reward__close {
  position: absolute;
  top: 12px;
  right: 12px;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 50%;
  background: var(--surface-2);
  color: var(--muted);
  cursor: pointer;
}

.pinata-reward__close:hover {
  color: var(--text);
}

.pinata-reward__icon {
  display: grid;
  place-items: center;
  width: 54px;
  height: 54px;
  border-radius: 17px;
  background: color-mix(in srgb, var(--primary) 16%, var(--surface-2));
  color: var(--primary);
}

.pinata-reward__kicker {
  font-size: 10.5px;
  font-weight: 760;
  letter-spacing: 0.1em;
  text-transform: uppercase;
  color: var(--primary);
}

.pinata-reward__card h2 {
  font-size: clamp(24px, 3.6vw, 32px);
  font-weight: 790;
  letter-spacing: -0.03em;
  line-height: 1.05;
}

.pinata-reward__text {
  margin: 2px 0 0;
  max-width: 38ch;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--text-soft);
}

.pinata-reward__sign {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--muted);
}

.pinata-reward__btn {
  width: 100%;
  justify-content: center;
  margin-top: 8px;
  height: 44px;
}

@keyframes pinata-bob {
  0%,
  100% {
    transform: translateY(0) rotate(-3deg);
  }
  50% {
    transform: translateY(-6px) rotate(3deg);
  }
}

@keyframes pinata-shake {
  0% {
    transform: rotate(0) scale(1);
  }
  25% {
    transform: rotate(-11deg) scale(1.07);
  }
  55% {
    transform: rotate(9deg) scale(0.97);
  }
  80% {
    transform: rotate(-4deg) scale(1.03);
  }
  100% {
    transform: rotate(0) scale(1);
  }
}

@keyframes pinata-piece {
  0% {
    opacity: 1;
    transform: translate(-50%, -50%) rotate(0) scale(0.5);
  }
  70% {
    opacity: 1;
  }
  100% {
    opacity: 0;
    transform: translate(calc(-50% + var(--dx)), calc(-50% + var(--dy))) rotate(var(--rot)) scale(1.1);
  }
}

@keyframes pinata-fall {
  0% {
    opacity: 0;
    transform: translateY(-10vh) rotate(0);
  }
  8% {
    opacity: 1;
  }
  85% {
    opacity: 1;
  }
  100% {
    opacity: 0;
    transform: translateY(112vh) rotate(var(--spin));
  }
}

@keyframes pinata-fade {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

@keyframes pinata-pop {
  from {
    opacity: 0;
    transform: translateY(14px) scale(0.94);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

@media (max-width: 720px) {
  .pinata {
    right: 14px;
    bottom: 14px;
    width: 124px;
  }

  .pinata__stage {
    width: 112px;
    height: 116px;
  }

  .pinata__star {
    width: 101px;
    height: 116px;
  }

  .pinata-reward__card {
    padding: 24px 18px 18px;
    border-radius: 20px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .pinata__star {
    animation: none;
  }

  .pinata__star--hit {
    animation: none;
  }

  .pinata-reward__piece {
    display: none;
  }
}
</style>
