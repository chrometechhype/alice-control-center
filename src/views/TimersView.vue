<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  AlarmClock,
  Bell,
  BellRing,
  CalendarClock,
  Clock,
  Info,
  LoaderCircle,
  Moon,
  Plus,
  RefreshCw,
  Repeat,
  Sunrise,
  Trash2,
  X,
} from '@lucide/vue';
import type { Reminder, TimerState } from '@shared/types';
import { api, errorMessage } from '@/lib/api';
import { clamp, formatDateTime, pluralRu } from '@/lib/format';
import { isConnected, pushToast, refreshTimers, store } from '@/lib/store';

const SLEEP_PRESETS = [15, 30, 45, 60, 90, 120];
const REMINDER_QUICK = [5, 15, 30, 60];
const MAX_LABEL = 60;
const MAX_TEXT = 200;

const now = ref(Date.now());
let ticker: number | undefined;

const sleepActive = computed(() => store.timers?.sleep ?? null);
const sleepRemainingMs = computed(() => {
  const sleep = sleepActive.value;
  if (!sleep) return 0;
  return Math.max(0, sleep.endsAt - now.value);
});
const sleepProgress = computed(() => {
  const sleep = sleepActive.value;
  if (!sleep) return 0;
  const total = Math.max(1, sleep.endsAt - sleep.createdAt);
  return clamp((sleep.endsAt - now.value) / total, 0, 1);
});
const sleepAction = ref<'' | 'set' | 'cancel'>('');
const sleepBusy = computed(() => sleepAction.value !== '');

const sleepPreset = ref<number | null>(30);
const sleepCustom = ref<number | null>(null);
const sleepLabel = ref('');

const sleepMinutesChosen = computed(() => {
  if (sleepCustom.value != null && Number.isFinite(sleepCustom.value)) return sleepCustom.value;
  return sleepPreset.value ?? 0;
});
const sleepCustomValid = computed(() => {
  if (sleepCustom.value == null) return true;
  const value = sleepCustom.value;
  return Number.isFinite(value) && value >= 1 && value <= 1440;
});
const sleepCanStart = computed(() => {
  if (sleepBusy.value) return false;
  if (sleepCustom.value != null) return sleepCustomValid.value;
  return sleepPreset.value != null;
});

const reminders = computed<Reminder[]>(() => store.timers?.reminders ?? []);

const reminderText = ref('');
const reminderMode = ref<'in' | 'at'>('in');
const reminderQuick = ref<number | null>(15);
const reminderCustom = ref<number | null>(null);
const reminderAt = ref(toLocalInput(Date.now() + 60 * 60_000));
const reminderRepeat = ref<'once' | 'daily'>('once');
const reminderBusy = ref(false);
const deletingId = ref('');

const reminderInMinutes = computed(() => {
  if (reminderCustom.value != null && Number.isFinite(reminderCustom.value)) return reminderCustom.value;
  return reminderQuick.value ?? 0;
});
const reminderInValid = computed(() => {
  if (reminderCustom.value == null) return true;
  const value = reminderCustom.value;
  return Number.isFinite(value) && value >= 0.1 && value <= 60 * 24 * 30;
});
const reminderCanAdd = computed(() => {
  if (reminderBusy.value || !reminderText.value.trim()) return false;
  if (reminderMode.value === 'in') return reminderInValid.value && reminderInMinutes.value > 0;
  const ms = Date.parse(reminderAt.value);
  return Number.isFinite(ms) && ms > Date.now();
});

function toLocalInput(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatCountdown(ms: number): string {
  if (ms <= 0) return '00:00';
  const total = Math.ceil(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function humanDuration(ms: number): string {
  if (ms <= 0) return 'меньше минуты';
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes} ${pluralRu(totalMinutes, ['минута', 'минуты', 'минут'])}`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    const restHours = hours % 24;
    return `${days} ${pluralRu(days, ['день', 'дня', 'дней'])}${restHours ? ` ${restHours} ч` : ''}`;
  }
  return minutes ? `${hours} ч ${minutes} мин` : `${hours} ч`;
}

function reminderCountdown(at: number): string {
  const diff = at - now.value;
  if (diff <= 0) return 'срабатывает…';
  return `через ${humanDuration(diff)}`;
}

function isReminderDueSoon(at: number): boolean {
  const diff = at - now.value;
  return diff > 0 && diff < 60_000;
}

function applyTimerState(state: TimerState): void {
  store.timers = state;
}

async function saveSleep(): Promise<void> {
  if (!sleepCanStart.value) return;
  sleepAction.value = 'set';
  try {
    const minutes =
      sleepCustom.value != null && Number.isFinite(sleepCustom.value)
        ? sleepCustom.value
        : (sleepPreset.value ?? 0);
    const label = sleepLabel.value.trim().slice(0, MAX_LABEL) || 'Сон';
    const state = await api.put<TimerState>('/timers/sleep', {
      seconds: Math.max(10, Math.min(86_400, Math.round(minutes * 60))),
      label,
    });
    applyTimerState(state);
    pushToast('ok', `Таймер сна: ${humanDuration(minutes * 60_000)}`);
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  } finally {
    sleepAction.value = '';
  }
}

async function cancelSleep(): Promise<void> {
  sleepAction.value = 'cancel';
  try {
    applyTimerState(await api.delete<TimerState>('/timers/sleep'));
    pushToast('info', 'Таймер сна отменён');
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  } finally {
    sleepAction.value = '';
  }
}

async function addReminder(): Promise<void> {
  if (!reminderCanAdd.value) return;
  const text = reminderText.value.trim().slice(0, MAX_TEXT);
  if (!text) return;
  reminderBusy.value = true;
  try {
    let state: TimerState;
    if (reminderMode.value === 'in') {
      state = await api.post<TimerState>('/timers/reminders', {
        text,
        inMinutes: reminderInMinutes.value,
        repeat: reminderRepeat.value,
      });
    } else {
      const at = Date.parse(reminderAt.value);
      if (!Number.isFinite(at)) throw new Error('Укажите дату и время напоминания');
      state = await api.post<TimerState>('/timers/reminders', {
        text,
        at,
        repeat: reminderRepeat.value,
      });
    }
    applyTimerState(state);
    reminderText.value = '';
    pushToast('ok', 'Напоминание добавлено');
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  } finally {
    reminderBusy.value = false;
  }
}

async function removeReminder(reminder: Reminder): Promise<void> {
  deletingId.value = reminder.id;
  try {
    applyTimerState(await api.delete<TimerState>(`/timers/reminders/${encodeURIComponent(reminder.id)}`));
    pushToast('info', 'Напоминание удалено');
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  } finally {
    deletingId.value = '';
  }
}

async function load(showToast = false): Promise<void> {
  const state = await refreshTimers();
  if (showToast) {
    if (state) pushToast('ok', 'Таймеры обновлены');
    else pushToast('error', 'Не удалось получить состояние таймеров');
  }
}

function pickPreset(minutes: number): void {
  sleepCustom.value = null;
  sleepPreset.value = minutes;
}

function pickQuick(minutes: number): void {
  reminderCustom.value = null;
  reminderQuick.value = minutes;
}

// Choosing a time in the past is an easy mistake on a phone: nudge the picker to the future.
watch(reminderMode, (mode) => {
  if (mode === 'at') {
    const current = Date.parse(reminderAt.value);
    if (!Number.isFinite(current) || current <= Date.now()) {
      reminderAt.value = toLocalInput(Date.now() + 60 * 60_000);
    }
  }
});

onMounted(() => {
  void load();
  ticker = window.setInterval(() => {
    now.value = Date.now();
  }, 500);
});

onUnmounted(() => {
  if (ticker) window.clearInterval(ticker);
});
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Таймеры и напоминания</h1>
        <p>
          Таймер сна ставит воспроизведение на паузу, а напоминания отправляют Алисе готовую фразу.
          Всё считается в процессе панели и сохраняется между перезапусками.
        </p>
      </div>
      <div class="page-head__actions">
        <button class="btn" @click="load(true)">
          <RefreshCw :size="15" />
          Обновить
        </button>
      </div>
    </div>

    <div v-if="!isConnected" class="alert alert--info">
      <Info :size="15" />
      <div>
        Станция сейчас не в сети. Таймеры можно ставить и удалять — пауза и голос сработают, только
        когда панель снова соединится с колонкой.
      </div>
    </div>

    <div class="grid grid-2 timer-grid">
      <article class="card sleep-card">
        <div class="card-head">
          <div>
            <div class="card-title"><Moon :size="15" /> Таймер сна</div>
            <div class="card-sub">От 10 секунд до 24 часов · по нулю Алиса ставится на паузу</div>
          </div>
          <span v-if="sleepActive" class="pill pill--primary">
            <Clock :size="13" />
            активен
          </span>
          <span v-else class="pill pill--muted">
            <Clock :size="13" />
            выключен
          </span>
        </div>

        <div v-if="sleepActive" class="sleep-active">
          <div class="sleep-ring" :style="{ '--sleep-progress': sleepProgress }">
            <div class="sleep-ring__inner">
              <span class="sleep-time mono">{{ formatCountdown(sleepRemainingMs) }}</span>
              <span class="sleep-label truncate">{{ sleepActive.label }}</span>
            </div>
          </div>
          <div class="sleep-active__meta">
            <div>
              <div class="stat-label">Уснёт в</div>
              <div class="sleep-ends">{{ formatDateTime(sleepActive.endsAt) }}</div>
            </div>
            <div class="muted" style="font-size: 12px">
              Осталось {{ humanDuration(sleepRemainingMs) }}
            </div>
            <button class="btn btn--danger" :disabled="sleepBusy" @click="cancelSleep">
              <LoaderCircle v-if="sleepAction === 'cancel'" :size="15" class="spin" />
              <X v-else :size="15" />
              Отменить таймер
            </button>
          </div>
        </div>

        <div class="sleep-set">
          <div class="field">
            <label>Быстрый выбор</label>
            <div class="chip-row">
              <button
                v-for="minutes in SLEEP_PRESETS"
                :key="minutes"
                type="button"
                class="chip"
                :class="{ 'chip--active': sleepCustom == null && sleepPreset === minutes }"
                @click="pickPreset(minutes)"
              >
                {{ minutes >= 60 ? `${minutes / 60} ч` : `${minutes} мин` }}
              </button>
            </div>
          </div>

          <div class="sleep-custom">
            <div class="field">
              <label for="sleep-custom">Свои минуты</label>
              <input
                id="sleep-custom"
                v-model.number="sleepCustom"
                class="input"
                type="number"
                min="1"
                max="1440"
                step="1"
                placeholder="например 25"
                :aria-invalid="!sleepCustomValid"
              />
            </div>
            <div class="field sleep-custom__label">
              <label for="sleep-label">Подпись</label>
              <input
                id="sleep-label"
                v-model="sleepLabel"
                class="input"
                :maxlength="MAX_LABEL"
                placeholder="до конца фильма"
              />
            </div>
            <button class="btn btn--primary" :disabled="!sleepCanStart" @click="saveSleep">
              <LoaderCircle v-if="sleepAction === 'set'" :size="15" class="spin" />
              <Moon v-else :size="15" />
              {{ sleepActive ? 'Переставить' : 'Запустить' }}
            </button>
          </div>
          <div v-if="!sleepCustomValid" class="field-hint field-hint--error">
            Свои минуты: от 1 до 1440.
          </div>
          <div class="field-hint">
            Выбрано: <strong>{{ sleepMinutesChosen || '—' }} мин</strong>.
            {{
              sleepCustom != null
                ? 'Своё значение важнее быстрых кнопок.'
                : 'Нажмите на быструю кнопку или введите своё число.'
            }}
          </div>
        </div>
      </article>

      <article class="card reminder-card">
        <div class="card-head">
          <div>
            <div class="card-title"><BellRing :size="15" /> Напоминания Алисе</div>
            <div class="card-sub">Алиса произнесёт текст вслух в назначенное время</div>
          </div>
          <span class="pill pill--muted">
            <Bell :size="13" />
            {{ reminders.length }}
          </span>
        </div>

        <div class="reminder-form">
          <div class="field">
            <label for="reminder-text">Что напомнить</label>
            <input
              id="reminder-text"
              v-model="reminderText"
              class="input"
              :maxlength="MAX_TEXT"
              placeholder="Например: пора принять лекарство"
              @keyup.enter="addReminder"
            />
          </div>

          <div class="row-wrap" style="gap: 10px; align-items: flex-end">
            <div class="field" style="flex: 1 1 220px; min-width: 0">
              <label>Когда</label>
              <div class="segmented segmented--fill">
                <button
                  type="button"
                  class="seg"
                  :class="{ active: reminderMode === 'in' }"
                  @click="reminderMode = 'in'"
                >
                  <Clock :size="14" />
                  Через
                </button>
                <button
                  type="button"
                  class="seg"
                  :class="{ active: reminderMode === 'at' }"
                  @click="reminderMode = 'at'"
                >
                  <CalendarClock :size="14" />
                  На время
                </button>
              </div>
            </div>
            <div class="field" style="flex: 1 1 200px; min-width: 0">
              <label>Повтор</label>
              <div class="segmented segmented--fill">
                <button
                  type="button"
                  class="seg"
                  :class="{ active: reminderRepeat === 'once' }"
                  @click="reminderRepeat = 'once'"
                >
                  <Bell :size="14" />
                  Один раз
                </button>
                <button
                  type="button"
                  class="seg"
                  :class="{ active: reminderRepeat === 'daily' }"
                  @click="reminderRepeat = 'daily'"
                >
                  <Repeat :size="14" />
                  Каждый день
                </button>
              </div>
            </div>
          </div>

          <template v-if="reminderMode === 'in'">
            <div class="field">
              <label>Через сколько</label>
              <div class="chip-row">
                <button
                  v-for="minutes in REMINDER_QUICK"
                  :key="minutes"
                  type="button"
                  class="chip"
                  :class="{ 'chip--active': reminderCustom == null && reminderQuick === minutes }"
                  @click="pickQuick(minutes)"
                >
                  +{{ minutes }} мин
                </button>
                <div class="chip-input">
                  <input
                    v-model.number="reminderCustom"
                    class="input"
                    type="number"
                    min="1"
                    max="43200"
                    step="1"
                    placeholder="свои минуты"
                    aria-label="Своё количество минут"
                  />
                  <span class="muted">мин</span>
                </div>
              </div>
              <div v-if="!reminderInValid" class="field-hint field-hint--error">
                Свои минуты: от 1 до 43200.
              </div>
            </div>
          </template>
          <template v-else>
            <div class="field">
              <label for="reminder-at">Дата и время</label>
              <input id="reminder-at" v-model="reminderAt" class="input" type="datetime-local" />
            </div>
          </template>

          <div class="row" style="gap: 10px; align-items: center; flex-wrap: wrap">
            <button class="btn btn--primary" :disabled="!reminderCanAdd" @click="addReminder">
              <LoaderCircle v-if="reminderBusy" :size="15" class="spin" />
              <Plus v-else :size="15" />
              Добавить напоминание
            </button>
            <span v-if="reminderMode === 'in' && reminderInMinutes > 0" class="muted" style="font-size: 12px">
              Сработает в {{ formatDateTime(now + reminderInMinutes * 60_000) }}
            </span>
          </div>
        </div>
      </article>
    </div>

    <article class="card card--flush reminder-list-card">
      <div class="card-head" style="padding: 14px 16px 0; margin-bottom: 8px">
        <div>
          <div class="card-title"><AlarmClock :size="15" /> Очередь напоминаний</div>
          <div class="card-sub">Ближайшие сверху · ежедневные после срабатывания переезжают на следующие сутки</div>
        </div>
      </div>

      <div v-if="reminders.length" class="reminder-list scroll-pane">
        <div
          v-for="item in reminders"
          :key="item.id"
          class="reminder-row"
          :class="{ 'reminder-row--soon': isReminderDueSoon(item.at) }"
        >
          <span class="reminder-row__icon" :class="{ 'reminder-row__icon--daily': item.repeat === 'daily' }">
            <Repeat v-if="item.repeat === 'daily'" :size="15" />
            <Bell v-else :size="15" />
          </span>
          <div class="reminder-row__main">
            <div class="reminder-row__text">{{ item.text }}</div>
            <div class="reminder-row__meta">
              <span class="mono">{{ formatDateTime(item.at) }}</span>
              <span>·</span>
              <span>{{ reminderCountdown(item.at) }}</span>
              <span>·</span>
              <span>{{ item.repeat === 'daily' ? 'каждый день' : 'один раз' }}</span>
            </div>
          </div>
          <button
            type="button"
            class="btn btn--ghost btn--icon btn--sm"
            :disabled="deletingId === item.id"
            :title="`Удалить напоминание «${item.text}»`"
            :aria-label="`Удалить напоминание ${item.text}`"
            @click="removeReminder(item)"
          >
            <LoaderCircle v-if="deletingId === item.id" :size="15" class="spin" />
            <Trash2 v-else :size="15" />
          </button>
        </div>
      </div>
      <div v-else class="reminder-empty">
        <div class="empty-icon"><Sunrise :size="20" /></div>
        <div>
          <strong>Пока пусто</strong>
          <p>Добавьте напоминание выше — Алиса скажет текст в нужный момент.</p>
        </div>
      </div>
    </article>

    <details class="card card--soft help-fold">
      <summary><Info :size="15" /> Как это работает</summary>
      <div class="help-fold__body">
      <ul class="check-list">
        <li>
          <Info :size="14" />
          <span>Таймеры живут в процессе панели на этом компьютере, а не на станции: состояние хранится в <code>data/timers.json</code>.</span>
        </li>
        <li>
          <Info :size="14" />
          <span>По нулю таймер сна отправляет Алисе команду «пауза» через <code>q cli</code> по SSH — если станция недоступна, панель покажет ошибку в событии.</span>
        </li>
        <li>
          <Info :size="14" />
          <span>Напоминание — это обычная текстовая команда Алисе. Формулируйте её как просьбу: «напомни, что пора пить таблетку» или «скажи, что пора выходить».</span>
        </li>
        <li>
          <Info :size="14" />
          <span>Одновременно можно держать до 50 напоминаний; время — от 3 секунд до 30 дней вперёд, максимум на год.</span>
        </li>
      </ul>
          </div>
    </details>
  </div>
</template>

<style scoped>
.timer-grid {
  align-items: stretch;
}

.timer-grid > .card {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.timer-grid .sleep-set {
  flex: 1;
}

.sleep-card .sleep-set {
  justify-content: space-between;
}

.reminder-card .reminder-form {
  flex: 1;
  justify-content: space-between;
}

.sleep-active {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
  padding: 12px;
  margin-bottom: 12px;
  border-radius: 18px;
  background: var(--surface-2);
}

.sleep-ring {
  --sleep-progress: 0;
  width: 104px;
  height: 104px;
  flex: none;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background:
    conic-gradient(var(--primary) calc(var(--sleep-progress) * 360deg), var(--surface-3) 0);
  transition: background 0.3s linear;
}

.sleep-ring__inner {
  width: 84px;
  height: 84px;
  border-radius: 50%;
  background: var(--surface);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: 0 8px;
  text-align: center;
  min-width: 0;
}

.sleep-time {
  font-size: 20px;
  font-weight: 760;
  letter-spacing: -0.02em;
  line-height: 1;
}

.sleep-label {
  font-size: 10.5px;
  color: var(--muted);
  max-width: 92px;
}

.sleep-active__meta {
  display: flex;
  flex-direction: column;
  gap: 6px;
  align-items: flex-start;
  min-width: 0;
  flex: 1 1 150px;
}

.sleep-ends {
  font-size: 16px;
  font-weight: 680;
}

.sleep-set {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--text-soft);
  font-size: 12px;
  font-weight: 620;
  cursor: pointer;
  transition:
    background-color 0.2s var(--ease),
    color 0.2s var(--ease),
    border-color 0.2s var(--ease);
}

.chip:hover {
  border-color: var(--line-strong);
  color: var(--text);
}

.chip--active {
  background: var(--primary-soft);
  border-color: transparent;
  color: var(--on-primary-soft);
}

.sleep-custom {
  display: flex;
  align-items: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}

.sleep-custom > .field {
  flex: 1 1 120px;
  min-width: 0;
}

.sleep-custom > .sleep-custom__label {
  flex: 1.4 1 180px;
}

.chip-input {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.chip-input .input {
  width: 126px;
  height: 34px;
  padding: 0 12px;
}

.field-hint--error {
  color: var(--red);
}

.reminder-form {
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.reminder-list {
  display: flex;
  flex-direction: column;
}

.reminder-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 16px;
  border-top: 1px solid var(--line);
}

.reminder-row:first-child {
  border-top: none;
}

.reminder-row:hover {
  background: var(--surface-2);
}

.reminder-row--soon {
  background: color-mix(in srgb, var(--primary) 7%, transparent);
}

.reminder-row__icon {
  width: 30px;
  height: 30px;
  flex: none;
  border-radius: 10px;
  display: grid;
  place-items: center;
  background: var(--primary-soft);
  color: var(--on-primary-soft);
}

.reminder-row__icon--daily {
  background: var(--violet-soft);
  color: var(--violet);
}

.reminder-row__main {
  min-width: 0;
  flex: 1;
}

.reminder-row__text {
  font-size: 13px;
  font-weight: 620;
  overflow-wrap: anywhere;
}

.reminder-row__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 6px;
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--muted);
}

.reminder-empty {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-top: 1px solid var(--line);
  color: var(--text-soft);
}

.reminder-empty strong {
  font-size: 13px;
}

.reminder-empty p {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--muted);
}

@media (max-width: 560px) {
  .sleep-active {
    flex-direction: column;
    align-items: flex-start;
  }

  .sleep-ring {
    align-self: center;
  }
}
</style>
