<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch, type Component } from 'vue';
import { useRouter } from 'vue-router';
import {
  AlarmClock,
  Archive,
  AudioLines,
  Clock,
  CornerDownLeft,
  FlaskConical,
  FolderOpen,
  LayoutDashboard,
  Lightbulb,
  Mic,
  Moon,
  Pause,
  Play,
  Plug,
  Puzzle,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings,
  SkipForward,
  Sparkles,
  Square,
  SquareTerminal,
  Sun,
  Wifi,
  Workflow,
} from '@lucide/vue';
import type { SceneDefinition, SceneRunResult, TimerState } from '@shared/types';
import { api, errorMessage } from '@/lib/api';
import { sceneIcon } from '@/lib/sceneIcons';
import {
  isConnected,
  loadSnapshot,
  pushToast,
  refreshAudio,
  refreshProbe,
  store,
  toggleTheme,
} from '@/lib/store';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ (event: 'update:open', value: boolean): void }>();

interface CommandItem {
  id: string;
  label: string;
  hint?: string;
  group: string;
  icon: Component;
  keywords?: string;
  run: () => void | Promise<void>;
}

interface IndexedCommand extends CommandItem {
  index: number;
}

const NAV_ITEMS: Array<{ to: string; label: string; hint: string; icon: Component; keywords: string }> = [
  { to: '/', label: 'Обзор станции', hint: 'Метрики, громкость, быстрые действия', icon: LayoutDashboard, keywords: 'dashboard главная обзор станция' },
  { to: '/scenes', label: 'Сцены', hint: 'Готовые настроения в одно нажатие', icon: Sparkles, keywords: 'scenes сцены утро ночь кино вечеринка' },
  { to: '/timers', label: 'Таймеры и напоминания', hint: 'Таймер сна и голосовые напоминания', icon: AlarmClock, keywords: 'timers таймер сон напоминания будильник' },
  { to: '/alice', label: 'Алиса', hint: 'Локальные команды и плеер', icon: Mic, keywords: 'alice алиса плеер музыка голос' },
  { to: '/sounds', label: 'Sound Studio', hint: 'Звуки станции и предпросмотр', icon: AudioLines, keywords: 'sounds звуки sound studio' },
  { to: '/led', label: 'LED Studio', hint: 'Цвета и анимации кольца', icon: Lightbulb, keywords: 'led кольцо свет подсветка' },
  { to: '/fun', label: 'Fun Lab', hint: 'Световые эффекты и случайные звуки', icon: FlaskConical, keywords: 'fun lab эффекты приколы' },
  { to: '/wifi', label: 'Wi-Fi', hint: 'Сети, пароли и переключение', icon: Wifi, keywords: 'wifi wi-fi сеть вайфай' },
  { to: '/system', label: 'Системный монитор', hint: 'Железо, возможности, диагностика и логи', icon: Server, keywords: 'system система монитор железо логи' },
  { to: '/events', label: 'События', hint: 'Журнал действий и ошибок', icon: ScrollText, keywords: 'events события журнал лог' },
  { to: '/files', label: 'Файлы', hint: 'Разрешённые каталоги станции', icon: FolderOpen, keywords: 'files файлы проводник' },
  { to: '/terminal', label: 'Терминал', hint: 'Белый список команд', icon: SquareTerminal, keywords: 'terminal терминал консоль shell' },
  { to: '/backups', label: 'Бэкапы', hint: 'Резервные копии конфигурации и звуков', icon: Archive, keywords: 'backups бэкапы резервные копии' },
  { to: '/automation', label: 'Автоматизация', hint: 'Сценарии по реальным событиям', icon: Workflow, keywords: 'automation автоматизация сценарии триггеры' },
  { to: '/plugins', label: 'Плагины и YAM', hint: 'Статус YAM и плагинов', icon: Puzzle, keywords: 'plugins плагины yam' },
  { to: '/settings', label: 'Настройки', hint: 'Подключение, доступ по сети, тема', icon: Settings, keywords: 'settings настройки тема токен' },
  { to: '/setup', label: 'Мастер подключения', hint: 'Инструменты и первичная настройка', icon: Plug, keywords: 'setup мастер подключение' },
];

const router = useRouter();
const query = ref('');
const selectedIndex = ref(0);
const inputEl = ref<HTMLInputElement | null>(null);
const listEl = ref<HTMLDivElement | null>(null);
const scenes = ref<SceneDefinition[]>([]);
const scenesLoaded = ref(false);

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);

function close(): void {
  emit('update:open', false);
}

async function runScene(scene: SceneDefinition): Promise<void> {
  try {
    const result = await api.post<SceneRunResult>(`/scenes/${encodeURIComponent(scene.id)}/apply`);
    const failed = result.steps.filter((step) => !step.ok);
    if (!failed.length) pushToast('ok', `Сцена «${result.name}» выполнена`);
    else if (result.steps.some((step) => step.ok)) pushToast('info', `Сцена «${result.name}»: ${failed.length} шаг(ов) с ошибкой`);
    else pushToast('error', `Сцена «${result.name}» не сработала: ${failed[0]?.message ?? 'ошибка'}`);
    if (scene.steps.some((step) => step.kind === 'volume')) void refreshAudio().catch(() => undefined);
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  }
}

async function startSleep(minutes: number): Promise<void> {
  try {
    const state = await api.put<TimerState>('/timers/sleep', {
      seconds: minutes * 60,
      label: `Сон ${minutes} мин`,
    });
    store.timers = state;
    pushToast('ok', `Таймер сна на ${minutes} мин запущен`);
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  }
}

async function cancelSleep(): Promise<void> {
  try {
    store.timers = await api.delete<TimerState>('/timers/sleep');
    pushToast('info', 'Таймер сна отменён');
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  }
}

async function playerAction(action: 'play' | 'pause' | 'next' | 'stop'): Promise<void> {
  const labels: Record<typeof action, string> = {
    play: 'Продолжаем',
    pause: 'Пауза',
    next: 'Следующий трек',
    stop: 'Стоп',
  };
  try {
    await api.post('/alice/player', { action });
    pushToast('ok', `Алиса: ${labels[action].toLowerCase()}`);
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  }
}

async function refreshDevice(): Promise<void> {
  try {
    if (isConnected.value) {
      await refreshProbe();
      pushToast('ok', 'Данные устройства обновлены');
    } else {
      await loadSnapshot();
      pushToast('info', 'Состояние обновлено');
    }
  } catch (caught) {
    pushToast('error', errorMessage(caught));
  }
}

const allItems = computed<CommandItem[]>(() => {
  const items: CommandItem[] = [];
  for (const nav of NAV_ITEMS) {
    items.push({
      id: `nav:${nav.to}`,
      label: nav.label,
      hint: nav.hint,
      group: 'Переход',
      icon: nav.icon,
      keywords: nav.keywords,
      run: () => {
        void router.push(nav.to);
      },
    });
  }

  for (const scene of scenes.value) {
    items.push({
      id: `scene:${scene.id}`,
      label: `Сцена: ${scene.name}`,
      hint: scene.description,
      group: 'Сцены',
      icon: sceneIcon(scene.icon),
      keywords: `${scene.id} сцена scene запустить`,
      run: () => runScene(scene),
    });
  }

  items.push(
    {
      id: 'action:theme',
      label: 'Переключить тему',
      hint: store.theme === 'light' ? 'Включить тёмную' : 'Включить светлую',
      group: 'Действия',
      icon: store.theme === 'light' ? Moon : Sun,
      keywords: 'тема theme светлая тёмная переключить',
      run: () => toggleTheme(),
    },
    {
      id: 'action:refresh',
      label: 'Обновить данные со станции',
      hint: 'Перечитать устройство и возможности',
      group: 'Действия',
      icon: RefreshCw,
      keywords: 'обновить refresh перечитать',
      run: () => refreshDevice(),
    },
    {
      id: 'alice:pause',
      label: 'Алиса: пауза',
      hint: 'Поставить музыку на паузу',
      group: 'Алиса',
      icon: Pause,
      keywords: 'алиса пауза pause музыка плеер',
      run: () => playerAction('pause'),
    },
    {
      id: 'alice:play',
      label: 'Алиса: продолжить',
      hint: 'Снять паузу',
      group: 'Алиса',
      icon: Play,
      keywords: 'алиса продолжить play музыка плеер',
      run: () => playerAction('play'),
    },
    {
      id: 'alice:next',
      label: 'Алиса: следующий трек',
      hint: 'Переключить трек',
      group: 'Алиса',
      icon: SkipForward,
      keywords: 'алиса следующий трек next музыка',
      run: () => playerAction('next'),
    },
    {
      id: 'alice:stop',
      label: 'Алиса: стоп',
      hint: 'Остановить воспроизведение',
      group: 'Алиса',
      icon: Square,
      keywords: 'алиса стоп stop музыка плеер',
      run: () => playerAction('stop'),
    },
  );

  for (const minutes of [15, 30, 45, 60, 90]) {
    items.push({
      id: `sleep:${minutes}`,
      label: `Таймер сна на ${minutes} мин`,
      hint: 'По нулю — пауза на станции',
      group: 'Таймеры',
      icon: Moon,
      keywords: `сон таймер sleep ${minutes} минут`,
      run: () => startSleep(minutes),
    });
  }

  if (store.timers?.sleep) {
    items.push({
      id: 'sleep:cancel',
      label: 'Отменить таймер сна',
      hint: store.timers.sleep.label,
      group: 'Таймеры',
      icon: Clock,
      keywords: 'сон таймер sleep отменить сбросить',
      run: () => cancelSleep(),
    });
  }

  return items;
});

const filtered = computed<CommandItem[]>(() => {
  const tokens = query.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return allItems.value;
  return allItems.value.filter((item) => {
    const haystack = `${item.label} ${item.hint ?? ''} ${item.group} ${item.keywords ?? ''}`.toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
});

const groups = computed<Array<{ label: string; items: IndexedCommand[] }>>(() => {
  const out: Array<{ label: string; items: IndexedCommand[] }> = [];
  filtered.value.forEach((item, index) => {
    let bucket = out.find((group) => group.label === item.group);
    if (!bucket) {
      bucket = { label: item.group, items: [] };
      out.push(bucket);
    }
    bucket.items.push({ ...item, index });
  });
  return out;
});

const flat = computed<IndexedCommand[]>(() => groups.value.flatMap((group) => group.items));

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    query.value = '';
    selectedIndex.value = 0;
    void nextTick(() => inputEl.value?.focus());
    if (!scenesLoaded.value) {
      scenesLoaded.value = true;
      void api
        .get<{ scenes: SceneDefinition[] }>('/scenes')
        .then((result) => {
          scenes.value = result.scenes;
        })
        .catch(() => {
          // Scenes are optional in the palette: navigation and actions still work without them.
          scenesLoaded.value = false;
        });
    }
  },
);

watch(filtered, () => {
  const max = Math.max(0, flat.value.length - 1);
  if (selectedIndex.value > max) selectedIndex.value = max;
});

watch(selectedIndex, (index) => {
  void nextTick(() => {
    const node = listEl.value?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    node?.scrollIntoView({ block: 'nearest' });
  });
});

function move(delta: number): void {
  const count = flat.value.length;
  if (!count) return;
  selectedIndex.value = (selectedIndex.value + delta + count) % count;
}

function run(item: CommandItem | undefined): void {
  if (!item) return;
  close();
  void item.run();
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    move(1);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    move(-1);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    run(flat.value[selectedIndex.value]);
  } else if (event.key === 'Escape') {
    event.preventDefault();
    close();
  }
}

function onWindowKeydown(event: KeyboardEvent): void {
  if (props.open && event.key === 'Escape') close();
}

onMounted(() => window.addEventListener('keydown', onWindowKeydown));
onUnmounted(() => window.removeEventListener('keydown', onWindowKeydown));
</script>

<template>
  <Teleport to="body">
    <Transition name="palette">
      <div v-if="open" class="palette-backdrop" @mousedown.self="close">
        <div class="palette" role="dialog" aria-modal="true" aria-label="Командная палитра">
          <div class="palette-input">
            <Search :size="18" />
            <input
              ref="inputEl"
              v-model="query"
              type="text"
              autocomplete="off"
              spellcheck="false"
              placeholder="Куда идём или что запустить? Например: сцены, таймер, пауза…"
              aria-label="Поиск по командам"
              @keydown="onKeydown"
            />
            <kbd>Esc</kbd>
          </div>

          <div ref="listEl" class="palette-list" role="listbox" aria-label="Команды">
            <template v-for="group in groups" :key="group.label">
              <div class="palette-section">{{ group.label }}</div>
              <button
                v-for="item in group.items"
                :key="item.id"
                type="button"
                role="option"
                class="palette-item"
                :class="{ 'palette-item--active': item.index === selectedIndex }"
                :aria-selected="item.index === selectedIndex"
                :data-index="item.index"
                @mousedown.prevent
                @mouseenter="selectedIndex = item.index"
                @click="run(item)"
              >
                <span class="palette-item__icon"><component :is="item.icon" :size="16" /></span>
                <span class="palette-item__main">
                  <span class="palette-item__label">{{ item.label }}</span>
                  <span v-if="item.hint" class="palette-item__hint">{{ item.hint }}</span>
                </span>
                <CornerDownLeft v-if="item.index === selectedIndex" :size="14" class="palette-item__enter" />
              </button>
            </template>

            <div v-if="!groups.length" class="palette-empty">
              <Search :size="20" />
              <div>
                <strong>Ничего не нашлось</strong>
                <p>Попробуйте «сцена», «таймер», «файлы» или «пауза».</p>
              </div>
            </div>
          </div>

          <div class="palette-foot">
            <span><kbd>↑</kbd><kbd>↓</kbd> выбор</span>
            <span><kbd>Enter</kbd> запустить</span>
            <span><kbd>{{ isMac ? '⌘' : 'Ctrl' }}</kbd><kbd>K</kbd> палитра</span>
            <span class="palette-foot__count">{{ flat.length }} {{ flat.length === 1 ? 'команда' : 'команд' }}</span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: min(14vh, 120px) 16px 24px;
  background: rgba(5, 6, 8, 0.58);
  backdrop-filter: blur(6px);
}

.palette {
  width: min(640px, 100%);
  max-height: min(70vh, 620px);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 20px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  color: var(--text);
  box-shadow: 0 32px 80px -20px rgba(0, 0, 0, 0.65);
}

.palette-input {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--line);
  flex: none;
}

.palette-input svg {
  color: var(--muted);
  flex: none;
}

.palette-input input {
  flex: 1;
  min-width: 0;
  border: none;
  outline: none;
  background: transparent;
  font-size: 15px;
  padding: 2px 0;
}

.palette-input input::placeholder {
  color: var(--muted);
}

.palette-list {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  min-height: 0;
}

.palette-section {
  padding: 10px 10px 4px;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--muted);
}

.palette-item {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 9px 10px;
  border: none;
  border-radius: 12px;
  background: transparent;
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.palette-item--active {
  background: color-mix(in srgb, var(--primary) 14%, var(--surface-2));
}

.palette-item__icon {
  width: 34px;
  height: 34px;
  flex: none;
  display: grid;
  place-items: center;
  border-radius: 10px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  color: var(--text-soft);
}

.palette-item--active .palette-item__icon {
  background: var(--primary);
  border-color: transparent;
  color: var(--primary-ink);
}

.palette-item__main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.palette-item__label {
  font-size: 13.5px;
  font-weight: 630;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.palette-item__hint {
  font-size: 11.5px;
  color: var(--muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.palette-item__enter {
  flex: none;
  color: var(--muted);
}

.palette-empty {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 26px 16px;
  color: var(--muted);
}

.palette-empty strong {
  color: var(--text);
  font-size: 13.5px;
}

.palette-empty p {
  margin: 2px 0 0;
  font-size: 12px;
}

.palette-foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 14px;
  padding: 9px 14px;
  border-top: 1px solid var(--line);
  background: var(--surface-2);
  font-size: 11px;
  color: var(--muted);
  flex: none;
}

.palette-foot > span {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.palette-foot__count {
  margin-left: auto;
}

kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 5px;
  border-radius: 5px;
  border: 1px solid var(--line-strong);
  background: var(--surface);
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-soft);
}

.palette-enter-active,
.palette-leave-active {
  transition: opacity 0.16s ease;
}

.palette-enter-active .palette,
.palette-leave-active .palette {
  transition: transform 0.16s ease, opacity 0.16s ease;
}

.palette-enter-from,
.palette-leave-to {
  opacity: 0;
}

.palette-enter-from .palette,
.palette-leave-to .palette {
  transform: translateY(-8px) scale(0.985);
  opacity: 0;
}

@media (max-width: 560px) {
  .palette-backdrop {
    padding: 10px;
    align-items: flex-start;
  }

  .palette {
    max-height: calc(100vh - 20px);
  }

  .palette-foot > span:not(.palette-foot__count) {
    display: none;
  }

  .palette-foot__count {
    margin-left: 0;
  }
}
</style>
