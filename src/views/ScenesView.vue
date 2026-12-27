<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  Check,
  CircleOff,
  Clock,
  Info,
  Lightbulb,
  LoaderCircle,
  MessageSquare,
  Play,
  RefreshCw,
  Sparkles,
  Volume2,
  X,
} from '@lucide/vue';
import type { SceneDefinition, SceneRunResult, SceneStep, SceneStepKind } from '@shared/types';
import OfflineState from '@/components/OfflineState.vue';
import EmptyState from '@/components/EmptyState.vue';
import { api, errorMessage } from '@/lib/api';
import { formatDateTime } from '@/lib/format';
import { sceneIcon } from '@/lib/sceneIcons';
import { everConnected, isConnected, pushToast, refreshAudio } from '@/lib/store';

const scenes = ref<SceneDefinition[]>([]);
const loading = ref(false);
const error = ref('');
const runningId = ref('');
const results = ref<Record<string, SceneRunResult>>({});
const lastResult = ref<SceneRunResult | null>(null);

const orderedScenes = computed(() => scenes.value);
const lastOk = computed(() => {
  const result = lastResult.value;
  if (!result) return false;
  return result.steps.every((step) => step.ok);
});

function stepText(step: SceneStep): string {
  switch (step.kind) {
    case 'volume':
      return `Громкость ${step.volumePct ?? 0}%`;
    case 'led':
      return `Кольцо: ${step.effect ?? 'solid'} · ${step.seconds ?? 8} с`;
    case 'ledOff':
      return 'Кольцо выключено';
    case 'say':
      return `Алиса: «${step.text ?? ''}»`;
    case 'pause':
      return `Пауза ${step.seconds ?? 1} с`;
    case 'mute':
      return 'Без звука';
    default:
      return step.kind;
  }
}

function stepKindLabel(kind: SceneStepKind): string {
  switch (kind) {
    case 'volume':
      return 'Громкость';
    case 'led':
      return 'Кольцо';
    case 'ledOff':
      return 'Кольцо выключено';
    case 'say':
      return 'Голос Алисы';
    case 'pause':
      return 'Пауза';
    case 'mute':
      return 'Без звука';
    default:
      return kind;
  }
}

function stepIcon(kind: SceneStepKind) {
  switch (kind) {
    case 'volume':
      return Volume2;
    case 'led':
      return Lightbulb;
    case 'ledOff':
      return CircleOff;
    case 'say':
      return MessageSquare;
    case 'pause':
      return Clock;
    default:
      return Sparkles;
  }
}

function sceneResult(id: string): SceneRunResult | null {
  return results.value[id] ?? null;
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const result = await api.get<{ scenes: SceneDefinition[] }>('/scenes');
    scenes.value = result.scenes;
  } catch (caught) {
    error.value = errorMessage(caught);
  } finally {
    loading.value = false;
  }
}

async function apply(scene: SceneDefinition): Promise<void> {
  if (runningId.value) return;
  runningId.value = scene.id;
  try {
    const result = await api.post<SceneRunResult>(`/scenes/${encodeURIComponent(scene.id)}/apply`);
    results.value = { ...results.value, [scene.id]: result };
    lastResult.value = result;
    const failed = result.steps.filter((step) => !step.ok);
    const succeeded = result.steps.filter((step) => step.ok);
    if (!failed.length) {
      pushToast('ok', `Сцена «${result.name}» выполнена`);
    } else if (succeeded.length) {
      pushToast('info', `Сцена «${result.name}»: ${succeeded.length} из ${result.steps.length} шагов, ошибок — ${failed.length}`);
    } else {
      pushToast('error', `Сцена «${result.name}» не сработала: ${failed[0]?.message ?? 'ошибка'}`);
    }
    // A scene with a volume step moved the station's Master behind the panel's back.
    if (scene.steps.some((step) => step.kind === 'volume')) {
      void refreshAudio().catch(() => undefined);
    }
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  } finally {
    runningId.value = '';
  }
}

onMounted(() => {
  void load();
});
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Сцены</h1>
        <p>
          Готовые настроения станции в одно нажатие: громкость, кольцо и голос Алисы. Фраза звучит,
          пока горит кольцо, а результат по шагам остаётся на экране.
        </p>
      </div>
      <div class="page-head__actions">
        <button class="btn" :disabled="loading" @click="load">
          <RefreshCw :size="15" :class="{ spin: loading }" />
          Обновить
        </button>
      </div>
    </div>

    <OfflineState v-if="!everConnected" feature="Сцены управляют громкостью, кольцом и голосом Алисы — нужна связь со станцией." />

    <template v-else>
      <div v-if="!isConnected" class="alert alert--warn">
        <Info :size="15" />
        <div>
          Станция сейчас не в сети. Сцена запустится, но шаги без связи вернут ошибку — подождите
          восстановления соединения.
        </div>
      </div>

      <div v-if="error" class="alert alert--error">
        <X :size="15" />
        <div>{{ error }}</div>
      </div>

      <div v-if="orderedScenes.length" class="scene-grid">
        <article
          v-for="scene in orderedScenes"
          :key="scene.id"
          class="card scene-tile"
          :class="{ 'scene-tile--running': runningId === scene.id }"
          :style="{ '--scene-accent': scene.accent }"
        >
          <div class="scene-tile__head">
            <span class="scene-tile__icon">
              <component :is="sceneIcon(scene.icon)" :size="22" />
            </span>
            <div class="scene-tile__title">
              <h3>{{ scene.name }}</h3>
              <p>{{ scene.description }}</p>
            </div>
          </div>

          <ul class="scene-steps">
            <li v-for="(step, index) in scene.steps" :key="`${scene.id}-${index}`">
              <component :is="stepIcon(step.kind)" :size="13" />
              <span>{{ stepText(step) }}</span>
            </li>
          </ul>

          <div class="scene-tile__foot">
            <button
              class="btn btn--primary scene-apply"
              :disabled="Boolean(runningId)"
              @click="apply(scene)"
            >
              <LoaderCircle v-if="runningId === scene.id" :size="15" class="spin" />
              <Play v-else :size="15" />
              {{ runningId === scene.id ? 'Выполняется…' : 'Запустить' }}
            </button>
            <span v-if="sceneResult(scene.id)" class="pill" :class="sceneResult(scene.id)?.ok ? 'pill--ok' : 'pill--error'">
              <component :is="sceneResult(scene.id)?.ok ? Check : X" :size="12" />
              {{ sceneResult(scene.id)?.ok ? 'запускалась' : 'ошибка' }}
            </span>
          </div>
        </article>
      </div>
      <EmptyState
        v-else-if="!loading"
        title="Сцен пока нет"
        text="Сервер не вернул ни одной сцены — проверьте, что backend обновлён до v2."
      />

      <article v-if="lastResult" class="card card--flush scene-result">
        <div class="card-head" style="padding: 18px 20px 0; margin-bottom: 10px">
          <div>
            <div class="card-title"><Sparkles :size="15" /> Результат последнего запуска</div>
            <div class="card-sub">
              {{ lastResult.name }} · {{ formatDateTime(lastResult.ranAt) }}
            </div>
          </div>
          <span class="pill" :class="lastOk ? 'pill--ok' : 'pill--warn'">
            {{ lastResult.steps.filter((step) => step.ok).length }} из {{ lastResult.steps.length }} шагов
          </span>
        </div>
        <div class="result-steps">
          <div
            v-for="(step, index) in lastResult.steps"
            :key="`result-${index}`"
            class="result-step"
            :class="{ 'result-step--failed': !step.ok }"
          >
            <span class="result-step__icon" :class="step.ok ? 'result-step__icon--ok' : 'result-step__icon--fail'">
              <component :is="step.ok ? Check : X" :size="13" />
            </span>
            <span class="result-step__kind">{{ stepKindLabel(step.kind) }}</span>
            <span class="result-step__message">{{ step.message }}</span>
          </div>
        </div>
      </article>

      <article class="card card--soft">
        <div class="card-title"><Info :size="15" /> Как это работает</div>
        <ul class="check-list mt-12">
          <li>
            <Info :size="14" />
            <span>Сцена — это упорядоченная программа из шагов: громкость через <code>amixer</code>, анимация кольца через LED-рендерер и фраза через <code>q cli</code>.</span>
          </li>
          <li>
            <Info :size="14" />
            <span>Шаги не прерывают друг друга: если на этой модели нет кольца, громкость и голос всё равно выполнятся, а ошибка шага попадёт в результат.</span>
          </li>
          <li>
            <Info :size="14" />
            <span>Анимации длятся считанные секунды — «Выполняется…» на кнопке означает, что сцена реально проигрывается на станции, а не зависла.</span>
          </li>
          <li>
            <Info :size="14" />
            <span>Сцены дублируются в командной палитре (<kbd>Ctrl</kbd> + <kbd>K</kbd>) — запускать можно с любой страницы панели.</span>
          </li>
        </ul>
      </article>
    </template>
  </div>
</template>

<style scoped>
.scene-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}

.scene-tile {
  display: flex;
  flex-direction: column;
  gap: 14px;
  position: relative;
  overflow: hidden;
  border-top: 3px solid var(--scene-accent, var(--primary));
}

.scene-tile::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: radial-gradient(
    120% 70% at 100% 0%,
    color-mix(in srgb, var(--scene-accent, var(--primary)) 16%, transparent),
    transparent 62%
  );
}

.scene-tile > * {
  position: relative;
  z-index: 1;
}

.scene-tile--running {
  border-color: color-mix(in srgb, var(--scene-accent, var(--primary)) 55%, var(--line));
}

.scene-tile__head {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.scene-tile__icon {
  width: 46px;
  height: 46px;
  flex: none;
  border-radius: 15px;
  display: grid;
  place-items: center;
  background: color-mix(in srgb, var(--scene-accent, var(--primary)) 18%, var(--surface));
  color: color-mix(in srgb, var(--scene-accent, var(--primary)) 72%, var(--text));
  border: 1px solid color-mix(in srgb, var(--scene-accent, var(--primary)) 26%, transparent);
}

.scene-tile__title {
  min-width: 0;
}

.scene-tile__title h3 {
  margin: 0;
  font-size: 15.5px;
  font-weight: 720;
  letter-spacing: -0.015em;
}

.scene-tile__title p {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--muted);
}

.scene-steps {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
  flex: 1;
}

.scene-steps li {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 12px;
  background: var(--surface-2);
  font-size: 12px;
  color: var(--text-soft);
  min-width: 0;
}

.scene-steps li svg {
  flex: none;
  color: color-mix(in srgb, var(--scene-accent, var(--primary)) 70%, var(--text));
}

.scene-steps li span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.scene-tile__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.scene-apply {
  min-width: 138px;
}

.scene-result {
  overflow: hidden;
}

.result-steps {
  display: flex;
  flex-direction: column;
}

.result-step {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 20px;
  border-top: 1px solid var(--line);
  font-size: 12.5px;
  min-width: 0;
}

.result-step--failed {
  background: color-mix(in srgb, var(--red) 6%, transparent);
}

.result-step__icon {
  width: 26px;
  height: 26px;
  flex: none;
  border-radius: 9px;
  display: grid;
  place-items: center;
}

.result-step__icon--ok {
  background: var(--green-soft);
  color: var(--green);
}

.result-step__icon--fail {
  background: var(--red-soft);
  color: var(--red);
}

.result-step__kind {
  flex: 0 0 auto;
  font-weight: 640;
  color: var(--text);
}

.result-step__message {
  color: var(--muted);
  min-width: 0;
  overflow-wrap: anywhere;
}

kbd {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 6px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  font-family: var(--font-mono);
  font-size: 10.5px;
  color: var(--text-soft);
}

@media (max-width: 1180px) {
  .scene-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 720px) {
  .scene-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
