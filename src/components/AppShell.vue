<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, type Component } from 'vue';
import { RouterLink, RouterView, useRoute } from 'vue-router';
import {
  AlarmClock,
  Archive,
  AudioLines,
  Check,
  Command,
  FlaskConical,
  FolderOpen,
  Info,
  LayoutDashboard,
  Lightbulb,
  LogOut,
  Menu,
  Mic,
  Moon,
  Plug,
  Puzzle,
  RefreshCw,
  ScrollText,
  Server,
  Settings,
  ShieldCheck,
  Snowflake,
  Sparkles,
  SquareTerminal,
  Sun,
  Workflow,
  Wifi,
  AlertTriangle,
  X,
} from '@lucide/vue';
import StatusPill from './StatusPill.vue';
import SocialLinks from './SocialLinks.vue';
import PlaybackBar from './PlaybackBar.vue';
import UpdateBanner from './UpdateBanner.vue';
import NewYearNotice from './NewYearNotice.vue';
import NewYearPinata from './NewYearPinata.vue';
import DevicePortrait from './DevicePortrait.vue';
import CommandPalette from './CommandPalette.vue';
import { detectDeviceVisual } from '@/lib/deviceVisual';
import {
  deviceName,
  dismissToast,
  isConnected,
  loadSnapshot,
  logout,
  pushToast,
  refreshProbe,
  store,
  toggleTheme,
} from '@/lib/store';
import { errorMessage } from '@/lib/api';
import { version as appVersion } from '../../package.json';

interface NavItem {
  to: string;
  label: string;
  icon: Component;
}

interface NavGroup {
  label: string;
  items: NavItem[];
}

const navGroups: NavGroup[] = [
  {
    label: 'Обзор',
    items: [
      { to: '/', label: 'Обзор станции', icon: LayoutDashboard },
      { to: '/system', label: 'Системный монитор', icon: Server },
      { to: '/events', label: 'События', icon: ScrollText },
    ],
  },
  {
    label: 'Станция',
    items: [
      { to: '/scenes', label: 'Сцены', icon: Sparkles },
      { to: '/timers', label: 'Таймеры', icon: AlarmClock },
      { to: '/sounds', label: 'Sound Studio', icon: AudioLines },
      { to: '/led', label: 'LED Studio', icon: Lightbulb },
      { to: '/fun', label: 'Fun Lab', icon: FlaskConical },
      { to: '/snowdown', label: 'Снежный тир', icon: Snowflake },
      { to: '/alice', label: 'Алиса', icon: Mic },
      { to: '/wifi', label: 'Wi-Fi', icon: Wifi },
    ],
  },
  {
    label: 'Инструменты',
    items: [
      { to: '/files', label: 'Файлы', icon: FolderOpen },
      { to: '/terminal', label: 'Терминал', icon: SquareTerminal },
      { to: '/backups', label: 'Бэкапы', icon: Archive },
      { to: '/automation', label: 'Автоматизация', icon: Workflow },
    ],
  },
  {
    label: 'Панель',
    items: [
      { to: '/settings', label: 'Настройки', icon: Settings },
      { to: '/plugins', label: 'Плагины и YAM', icon: Puzzle },
    ],
  },
];

const route = useRoute();
const sidebarOpen = ref(false);
const refreshing = ref(false);
const paletteOpen = ref(false);
const nowMs = ref(Date.now());

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
const paletteHint = isMac ? '⌘K' : 'Ctrl K';

const pageLabel = computed(() => {
  for (const group of navGroups) {
    const hit = group.items.find((item) =>
      item.to === '/' ? route.path === '/' : route.path.startsWith(item.to),
    );
    if (hit) return hit.label;
  }
  return 'Alice Control Center';
});

const deviceVisual = computed(() => detectDeviceVisual(store.info));
const themeTitle = computed(() => {
  const next = store.theme === 'light' ? 'тёмную' : 'светлую';
  if (store.themeMode === 'system') {
    return `Системная тема (${store.theme === 'dark' ? 'тёмная' : 'светлая'}). Включить ${next}`;
  }
  return `Включить ${next} тему`;
});
const wsLabel = computed(() =>
  store.wsState === 'online' ? 'Live' : store.wsState === 'connecting' ? 'Sync' : 'Offline',
);
const wsTone = computed(() =>
  store.wsState === 'online' ? 'pill--ok' : store.wsState === 'connecting' ? 'pill--warn' : 'pill--muted',
);

const activeSleep = computed(() => {
  const sleep = store.timers?.sleep;
  if (!sleep) return null;
  const left = Math.max(0, Math.round((sleep.endsAt - nowMs.value) / 1000));
  return { sleep, left };
});

function clockText(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

const sleepLabel = computed(() => {
  const active = activeSleep.value;
  if (!active) return '';
  return clockText(active.left);
});

const upcomingReminder = computed(() => {
  const list = store.timers?.reminders ?? [];
  if (!list.length) return null;
  return [...list].sort((a, b) => a.at - b.at)[0] ?? null;
});

const reminderLabel = computed(() => {
  const next = upcomingReminder.value;
  if (!next) return '';
  const diff = Math.max(0, Math.round((next.at - nowMs.value) / 60000));
  if (diff < 1) return 'меньше минуты';
  if (diff < 60) return `через ${diff} мин`;
  const hours = Math.round(diff / 60);
  return `через ${hours} ч`;
});

function onGlobalKeydown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    paletteOpen.value = !paletteOpen.value;
  }
}

let clockTimer: number | undefined;

watch(
  () => route.fullPath,
  () => {
    sidebarOpen.value = false;
  },
);

watch(paletteOpen, (open) => {
  if (open) sidebarOpen.value = false;
});

onMounted(() => {
  window.addEventListener('keydown', onGlobalKeydown);
  clockTimer = window.setInterval(() => {
    nowMs.value = Date.now();
  }, 1000);
});

onUnmounted(() => {
  window.removeEventListener('keydown', onGlobalKeydown);
  if (clockTimer) window.clearInterval(clockTimer);
});

async function refresh(): Promise<void> {
  if (refreshing.value) return;
  refreshing.value = true;
  try {
    if (isConnected.value) {
      await refreshProbe();
      pushToast('ok', 'Данные устройства обновлены');
    } else {
      await loadSnapshot();
      pushToast('info', 'Состояние обновлено');
    }
  } catch (error) {
    pushToast('error', errorMessage(error));
  } finally {
    refreshing.value = false;
  }
}
</script>

<template>
  <div class="shell">
    <div v-if="sidebarOpen" class="sidebar-scrim" @click="sidebarOpen = false" />
    <aside class="sidebar" :class="{ open: sidebarOpen }">
      <RouterLink to="/" class="brand" style="text-decoration: none; color: inherit">
        <div class="brand-mark"><AudioLines :size="20" /></div>
        <div style="min-width: 0">
          <div class="brand-name">Alice Control Center</div>
          <div class="brand-sub">Панель станции · v{{ appVersion }}</div>
        </div>
      </RouterLink>

      <div class="sidebar-controls">
        <div class="sidebar-controls__status">
          <StatusPill :state="store.status.state" :stability="store.status.stability" compact />
          <span class="pill topbar-ws" :class="wsTone" :title="`WebSocket: ${store.wsState}`">
            <Wifi :size="13" />
            {{ wsLabel }}
          </span>
        </div>
        <div class="sidebar-controls__actions">
          <button
            type="button"
            class="btn btn--icon btn--sm"
            title="Обновить данные"
            :disabled="refreshing"
            @click="refresh"
          >
            <RefreshCw :size="15" :class="{ spin: refreshing }" />
          </button>
          <button
            type="button"
            class="btn btn--icon btn--sm"
            :title="themeTitle"
            :disabled="store.updatingSettings"
            @click="toggleTheme"
          >
            <Moon v-if="store.theme === 'light'" :size="15" />
            <Sun v-else :size="15" />
          </button>
        </div>
      </div>

      <button type="button" class="palette-trigger" @click="paletteOpen = true">
        <Command :size="15" />
        <span>Команды и поиск</span>
        <kbd>{{ paletteHint }}</kbd>
      </button>

      <div v-if="activeSleep || upcomingReminder" class="sidebar-timer-chips">
        <RouterLink v-if="activeSleep" to="/timers" class="timer-chip timer-chip--sleep" :title="activeSleep.sleep.label">
          <Moon :size="13" />
          <span>Сон</span>
          <strong>{{ sleepLabel }}</strong>
        </RouterLink>
        <RouterLink v-if="upcomingReminder" to="/timers" class="timer-chip" :title="upcomingReminder.text">
          <AlarmClock :size="13" />
          <span class="truncate">{{ upcomingReminder.text }}</span>
          <strong>{{ reminderLabel }}</strong>
        </RouterLink>
      </div>

      <RouterLink to="/setup" class="device-mini">
        <div class="device-mini__portrait">
          <DevicePortrait :info="store.info" size="sm" :muted="!isConnected" />
        </div>
        <div class="device-mini__body">
          <span class="device-mini__name">{{ deviceName }}</span>
          <span class="device-mini__kind">{{ deviceVisual.tagline }}</span>
        </div>
        <div class="device-mini__meta">
          <span v-if="store.status.host">{{ store.status.host }}:{{ store.status.port ?? 2222 }}</span>
          <span v-else>Подключение не настроено</span>
          <span v-if="store.info?.firmware">Quasar {{ store.info.firmware }}</span>
          <span v-else-if="store.status.lastError" class="truncate">{{ store.status.lastError }}</span>
          <span v-else>Ожидание устройства</span>
        </div>
      </RouterLink>

      <nav class="nav">
        <template v-for="group in navGroups" :key="group.label">
          <div class="nav-group">{{ group.label }}</div>
          <RouterLink v-for="item in group.items" :key="item.to" :to="item.to" class="nav-link">
            <component :is="item.icon" :size="16" />
            <span class="truncate">{{ item.label }}</span>
            <span v-if="item.to === '/timers' && activeSleep" class="nav-badge">{{ sleepLabel }}</span>
          </RouterLink>
        </template>
      </nav>

      <div class="sidebar-foot">
        <RouterLink to="/setup" class="nav-link">
          <Plug :size="16" />
          <span>Мастер подключения</span>
        </RouterLink>
        <div class="row" style="padding: 0 4px">
          <span v-if="store.auth.required" class="pill pill--primary">
            <ShieldCheck :size="13" />
            LAN-сессия
          </span>
          <span v-else class="pill pill--muted">
            <ShieldCheck :size="13" />
            Локальный доступ
          </span>
          <span class="spacer" />
          <button
            v-if="store.auth.required"
            type="button"
            class="btn btn--ghost btn--icon btn--sm"
            title="Выйти"
            @click="logout"
          >
            <LogOut :size="15" />
          </button>
        </div>
        <div class="sidebar-social">
          <SocialLinks compact />
        </div>
      </div>
    </aside>

    <div class="main">
      <header class="topbar">
        <button
          type="button"
          class="btn btn--ghost btn--icon mobile-only"
          aria-label="Открыть меню"
          @click="sidebarOpen = true"
        >
          <Menu :size="18" />
        </button>
        <div class="topbar-title">
          <span class="topbar-title__page">{{ pageLabel }}</span>
          <span class="topbar-title__device mono truncate">{{ deviceName }}</span>
        </div>
        <div class="topbar-spacer" />
        <div class="topbar-actions">
          <RouterLink
            v-if="activeSleep"
            to="/timers"
            class="pill pill--primary topbar-timer"
            :title="activeSleep.sleep.label"
          >
            <Moon :size="13" />
            {{ sleepLabel }}
          </RouterLink>
          <RouterLink
            v-else-if="upcomingReminder"
            to="/timers"
            class="pill topbar-timer"
            :title="upcomingReminder.text"
          >
            <AlarmClock :size="13" />
            {{ reminderLabel }}
          </RouterLink>
          <button
            type="button"
            class="btn btn--icon btn--sm topbar-palette"
            :title="`Командная палитра (${paletteHint})`"
            aria-label="Открыть командную палитру"
            @click="paletteOpen = true"
          >
            <Command :size="15" />
          </button>
          <span class="pill topbar-ws" :class="wsTone" :title="`WebSocket: ${store.wsState}`">
            <Wifi :size="13" />
            {{ wsLabel }}
          </span>
          <StatusPill :state="store.status.state" :stability="store.status.stability" />
          <button
            type="button"
            class="btn btn--icon btn--sm"
            title="Обновить данные"
            :disabled="refreshing"
            @click="refresh"
          >
            <RefreshCw :size="15" :class="{ spin: refreshing }" />
          </button>
          <button
            type="button"
            class="btn btn--icon btn--sm"
            :title="themeTitle"
            :disabled="store.updatingSettings"
            @click="toggleTheme"
          >
            <Moon v-if="store.theme === 'light'" :size="15" />
            <Sun v-else :size="15" />
          </button>
        </div>
      </header>

      <NewYearNotice />

      <UpdateBanner />

      <RouterView />

      <PlaybackBar />

      <div class="toasts">
        <div v-for="item in store.toasts" :key="item.id" class="toast" :class="`toast--${item.kind}`">
          <Check v-if="item.kind === 'ok'" :size="15" />
          <AlertTriangle v-else-if="item.kind === 'error'" :size="15" />
          <Info v-else :size="15" />
          <span>{{ item.message }}</span>
          <button type="button" class="toast-close" aria-label="Закрыть" @click="dismissToast(item.id)">
            <X :size="13" />
          </button>
        </div>
      </div>
    </div>

    <CommandPalette v-model:open="paletteOpen" />
    <NewYearPinata />
  </div>
</template>
