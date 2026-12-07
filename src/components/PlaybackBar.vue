<script setup lang="ts">
import { computed, ref, watchEffect } from 'vue';
import { Music2 } from '@lucide/vue';
import { store } from '@/lib/store';

/**
 * Полоска «что сейчас играет» — видна всем, кто открыл панель: короткие звуки, голос Алисы в
 * сценариях и режим Яндекс Музыки в наушниках. Приходит по тому же WebSocket, что и метрики.
 */
const KIND_LABELS: Record<string, string> = {
  sound: 'звук',
  music: 'музыка',
  voice: 'голос Алисы',
};

const elapsed = ref('');

function tick(): void {
  const playing = store.nowPlaying;
  if (!playing?.since) {
    elapsed.value = '';
    return;
  }
  const started = new Date(playing.since).getTime();
  if (!Number.isFinite(started)) {
    elapsed.value = '';
    return;
  }
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  const minutes = Math.floor(seconds / 60);
  elapsed.value = minutes > 0 ? `${minutes}:${String(seconds % 60).padStart(2, '0')}` : `${seconds} с`;
}

let timer: number | undefined;
watchEffect((onCleanup) => {
  if (!store.nowPlaying) return;
  tick();
  timer = window.setInterval(tick, 1000);
  onCleanup(() => {
    if (timer) window.clearInterval(timer);
    timer = undefined;
  });
});

const kindLabel = computed(() => {
  const kind = store.nowPlaying?.kind;
  return kind ? KIND_LABELS[kind] ?? 'играет' : 'играет';
});
</script>

<template>
  <div v-if="store.nowPlaying" class="playback-bar" role="status" aria-live="polite">
    <Music2 :size="13" class="playback-bar__icon" />
    <span class="playback-bar__title">{{ store.nowPlaying.title }}</span>
    <span class="playback-bar__kind">{{ kindLabel }}</span>
    <span v-if="store.nowPlaying.detail" class="playback-bar__detail">{{ store.nowPlaying.detail }}</span>
    <span v-if="elapsed" class="playback-bar__elapsed">{{ elapsed }}</span>
  </div>
</template>

<style scoped>
.playback-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
  padding: 7px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  color: var(--muted);
  font-size: 12px;
  min-width: 0;
}

.playback-bar__icon {
  color: var(--station-accent, var(--text-soft));
  flex: none;
}

.playback-bar__title {
  color: var(--text-soft);
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.playback-bar__kind,
.playback-bar__detail,
.playback-bar__elapsed {
  flex: none;
  white-space: nowrap;
}

.playback-bar__elapsed {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}
</style>
