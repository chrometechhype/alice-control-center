<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import {
  ArrowLeft,
  ArrowRight,
  Info,
  LoaderCircle,
  Mic,
  Music2,
  Pause,
  Play,
  RefreshCw,
  Send,
  Square,
  ExternalLink,
} from '@lucide/vue';
import type { AlicePlayerStatus, AliceTrackLogInfo } from '@shared/types';
import OfflineState from '@/components/OfflineState.vue';
import { api, errorMessage } from '@/lib/api';
import { everConnected, pushToast } from '@/lib/store';

const QUICK_COMMANDS = [
  'включи музыку',
  'пауза',
  'продолжи',
  'следующий трек',
  'громкость 30',
  'какая погода',
  'который час',
  'выключи свет',
];

const status = ref<AlicePlayerStatus | null>(null);
const trackLog = ref<AliceTrackLogInfo | null>(null);
const command = ref('');
const sending = ref(false);
const playerBusy = ref('');
const loading = ref(false);
const trackLoading = ref(true);

async function load(showToast = false): Promise<void> {
  loading.value = true;
  try {
    status.value = await api.get<AlicePlayerStatus>('/alice/player');
    if (showToast) pushToast('ok', 'Состояние плеера обновлено');
  } catch (caught) {
    if (showToast) pushToast('error', errorMessage(caught));
  } finally {
    loading.value = false;
  }
}

async function loadTrack(): Promise<void> {
  trackLoading.value = true;
  try {
    const { track } = await api.get<{ track: AliceTrackLogInfo | null }>('/alice/player/track');
    trackLog.value = track;
  } catch (caught) {
    trackLog.value = null;
  } finally {
    trackLoading.value = false;
  }
}

async function send(text?: string): Promise<void> {
  const value = (text ?? command.value).trim();
  if (!value) return;
  sending.value = true;
  try {
    await api.post('/alice/command', { text: value });
    command.value = '';
    pushToast('ok', `Команда отправлена: «${value.slice(0, 60)}»`);
    await load();
    await loadTrack();
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  } finally {
    sending.value = false;
  }
}

type PlayerAction = 'play_pause' | 'play' | 'pause' | 'stop' | 'next' | 'prev';

async function player(action: PlayerAction): Promise<void> {
  playerBusy.value = action;
  try {
    await api.post('/alice/player', { action });
    pushToast('ok', 'Команда плееру отправлена');
    await load();
    await loadTrack();
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  } finally {
    playerBusy.value = '';
  }
}

function openTrackUrl(): void {
  if (!trackLog.value?.url) return;
  try {
    const url = new URL(trackLog.value.url);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
    window.open(url.href, '_blank', 'noopener,noreferrer');
  } catch {
    // Некорректный URL из лога — кнопка просто ничего не делает.
  }
}

let timer: number | undefined;
let trackTimer: number | undefined;
onMounted(() => {
  void load();
  void loadTrack();
  timer = window.setInterval(() => void load(), 5000);
  trackTimer = window.setInterval(() => void loadTrack(), 10000);
});
onUnmounted(() => {
  if (timer) window.clearInterval(timer);
  if (trackTimer) window.clearInterval(trackTimer);
});
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Алиса</h1>
        <p>
          Локальный ввод и плеер станции. Команды уходят через штатный <code>q cli</code> по SSH —
          без облачного аккаунта и без OAuth-токена.
        </p>
      </div>
      <div class="page-head__actions">
        <button class="btn" :disabled="loading" @click="load(true)">
          <RefreshCw :size="15" :class="{ spin: loading }" />
          Обновить
        </button>
      </div>
    </div>

    <OfflineState v-if="!everConnected" feature="Алиса и плеер работают через локальное соединение со станцией." />

    <template v-else>
      <div class="grid grid-2">
        <article class="card">
          <div class="card-title"><Mic :size="15" /> Команда Алисе</div>
          <p class="field-hint mt-8">
            То же, что сказать голосом: «включи музыку», «громкость 30», «какая погода». Алиса
            ответит вслух, а текст команды подтвердится здесь.
          </p>
          <div class="row mt-12" style="gap: 8px; align-items: flex-end; flex-wrap: wrap">
            <div class="field" style="flex: 1; min-width: 220px">
              <label for="alice-command">Что сказать</label>
              <input
                id="alice-command"
                v-model="command"
                class="input"
                maxlength="300"
                placeholder="Например: включи музыку"
                @keyup.enter="send()"
              />
            </div>
            <button class="btn btn--primary" :disabled="sending || !command.trim()" @click="send()">
              <LoaderCircle v-if="sending" :size="15" class="spin" />
              <Send v-else :size="15" />
              Отправить
            </button>
          </div>
          <div class="row mt-12" style="gap: 6px; flex-wrap: wrap">
            <button
              v-for="quick in QUICK_COMMANDS"
              :key="quick"
              class="btn btn--soft btn--sm"
              :disabled="sending"
              @click="send(quick)"
            >
              {{ quick }}
            </button>
          </div>
        </article>

        <article class="card">
          <div class="card-title"><Music2 :size="15" /> Плеер станции</div>
          <div class="mt-12">
            <div class="row" style="gap: 8px; align-items: center">
              <div class="stat-label">Сейчас играет</div>
              <span v-if="status?.nowPlaying" class="pill" :class="status.paused ? 'pill--warn' : 'pill--ok'">
                {{ status.paused ? 'На паузе' : 'Играет' }}
              </span>
            </div>
            <div style="font-size: 20px; font-weight: 700; margin-top: 4px">
              {{ status?.nowPlaying?.title || 'Станция не играет через панель' }}
            </div>
            <div class="muted" style="font-size: 12.5px; margin-top: 4px">
              {{ status?.nowPlaying?.detail || 'Название трека станция отдаёт только в облаке — здесь его нет.' }}
            </div>
          </div>

          <template v-if="trackLog">
            <div class="card card--soft mt-12">
              <div class="stat-label">Из логов станции (maind.log → track_start)</div>
              <div class="row mt-8" style="gap: 8px; flex-wrap: wrap; font-size: 13px">
                <div><strong>Track ID:</strong> {{ trackLog.trackId }}</div>
                <div><strong>Битрейт:</strong> {{ trackLog.bitrate }} kbps</div>
                <div><strong>Кодек:</strong> {{ trackLog.codec }}</div>
                <div><strong>Качество:</strong> {{ trackLog.quality }}</div>
              </div>
              <div class="mt-8" style="font-size: 12px; word-break: break-all">
                <strong>URL потока:</strong><br />
                <code>{{ trackLog.url }}</code>
              </div>
              <button class="btn btn--sm mt-8" @click="openTrackUrl" style="align-self: flex-start">
                <ExternalLink :size="13" /> Открыть URL
              </button>
              <div class="muted mt-4" style="font-size: 11px">
                Обложка, исполнитель, название и длительность локально недоступны — они в облаке Яндекса.
              </div>
            </div>
          </template>
          <template v-else-if="trackLoading">
            <div class="muted mt-12" style="font-size: 12px">
              <LoaderCircle :size="14" class="spin" /> Загрузка трека из логов…
            </div>
          </template>
          <template v-else>
            <div class="muted mt-12" style="font-size: 12px">
              Локальный трек не найден в логах (возможно, музыка не играла).
            </div>
          </template>

          <div class="row mt-16" style="gap: 8px; flex-wrap: wrap">
            <button class="btn" :disabled="Boolean(playerBusy)" title="Предыдущий трек" @click="player('prev')">
              <LoaderCircle v-if="playerBusy === 'prev'" :size="15" class="spin" />
              <ArrowLeft v-else :size="15" />
              Назад
            </button>
            <button class="btn btn--primary" :disabled="Boolean(playerBusy)" title="Пауза или продолжить" @click="player('play_pause')">
              <LoaderCircle v-if="playerBusy === 'play_pause'" :size="15" class="spin" />
              <component :is="status?.paused ? Play : Pause" v-else :size="15" />
              {{ status?.paused ? 'Продолжить' : 'Пауза' }}
            </button>
            <button class="btn" :disabled="Boolean(playerBusy)" title="Продолжить воспроизведение" @click="player('play')">
              <LoaderCircle v-if="playerBusy === 'play'" :size="15" class="spin" />
              <Play v-else :size="15" />
              Играть
            </button>
            <button class="btn" :disabled="Boolean(playerBusy)" title="Следующий трек" @click="player('next')">
              <LoaderCircle v-if="playerBusy === 'next'" :size="15" class="spin" />
              <ArrowRight v-else :size="15" />
              Вперёд
            </button>
            <button class="btn btn--ghost" :disabled="Boolean(playerBusy)" title="Остановить воспроизведение" @click="player('stop')">
              <LoaderCircle v-if="playerBusy === 'stop'" :size="15" class="spin" />
              <Square v-else :size="15" />
              Стоп
            </button>
          </div>

          <div class="mt-12 muted" style="font-size: 12px">
            <template v-if="status?.lastAction">
              Последняя команда: {{ status.lastAction }}
              <template v-if="status.lastActionAt">
                · {{ new Date(status.lastActionAt).toLocaleTimeString('ru-RU') }}
              </template>
            </template>
            <template v-else>Кнопки шлют команды Алисе («пауза», «продолжи», «следующий трек»).</template>
          </div>
        </article>
      </div>

      <article class="card card--soft mt-16">
        <div class="card-title"><Info :size="15" /> Как это устроено</div>
        <ul class="check-list mt-12">
          <li><Info :size="14" /><span>Команда — это текстовый ввод Алисы (<code>Vins.TextInput</code>), тот же, что при голосовом запросе.</span></li>
          <li><Info :size="14" /><span>Плеер: кнопки шлют Алисе текст «пауза», «продолжи», «следующий трек», «предыдущий трек». CLI-клавиши (p/n/l/o) не работают — станция их игнорирует.</span></li>
          <li><Info :size="14" /><span>Между командами панель держит паузу 2,5 секунды — чтобы случайно не устроить Алисе спам.</span></li>
          <li><Info :size="14" /><span>Название трека из логов: парсим <code>maind.log</code> за событием <code>track_start</code> (track ID, URL, битрейт, кодек, качество). Обложка, исполнитель, название и длительность — только в облаке, без OAuth недоступны.</span></li>
        </ul>
      </article>
    </template>
  </div>
</template>
