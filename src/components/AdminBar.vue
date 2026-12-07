<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Clock, Download, Globe, Package, Users } from '@lucide/vue';
import type { AdminBarStatus } from '@shared/types';
import { ApiError, api } from '@/lib/api';
import { formatUptime, formatNumber, pluralRu } from '@/lib/format';

/**
 * Тонкая полоска для владельца панели: сколько скачали, как долго работает этот экземпляр и кто
 * держит панель открытой прямо сейчас. Для всех остальных эндпоинт отвечает 404 — полоска просто
 * не появляется, и панель не выдаёт, что у неё есть админ-вид.
 */
const status = ref<AdminBarStatus | null>(null);
const hidden = ref(false);
let timer: number | undefined;

async function load(): Promise<void> {
  try {
    status.value = await api.get<AdminBarStatus>('/insights/admin-bar', 10_000);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      hidden.value = true;
      if (timer) window.clearInterval(timer);
    }
    // Сетевые сбои просто оставляют последние цифры до следующего тика.
  }
}

const who = computed(() => {
  const list = status.value?.viewersList ?? [];
  if (!list.length) return '—';
  return list
    .map((viewer) => viewer.nick ?? (viewer.address === 'loopback' ? 'этот компьютер' : viewer.address))
    .join(', ');
});

onMounted(() => {
  void load();
  timer = window.setInterval(() => void load(), 20_000);
});

onBeforeUnmount(() => {
  if (timer) window.clearInterval(timer);
});
</script>

<template>
  <footer v-if="!hidden && status" class="admin-bar" aria-label="Админ-статус панели">
    <span
      class="admin-bar__item"
      title="Сколько раз скачали ZIP-архивы панели с GitHub. Одно скачивание бывает и чьим-то обновлением, так что это не число людей."
    >
      <Download :size="13" />
      <strong>{{ formatNumber(status.downloadsTotal) }}</strong>&nbsp;скачали
    </span>
    <span
      v-if="status.latest"
      class="admin-bar__item"
      :title="`Сколько раз скачали архив версии ${status.latest.version}.`"
    >
      <Package :size="13" />
      <strong>{{ formatNumber(status.latest.downloads) }}</strong>&nbsp;у {{ status.latest.version }}
    </span>
    <span class="admin-bar__item" title="Как долго работает этот экземпляр панели без перезапуска.">
      <Clock :size="13" />
      панель в сети&nbsp;<strong>{{ formatUptime(status.uptimeSec) }}</strong>
    </span>
    <span
      v-if="status.online != null"
      class="admin-bar__item"
      :title="`Сколько копий панели отмечались во внешнем счётчике за последние ${Math.round(status.windowSec / 60)} минут. Каждая панель раз в пять минут отправляет одну анонимную отметку.`"
    >
      <Globe :size="13" />
      <strong>{{ status.online }}</strong>&nbsp;{{
        pluralRu(status.online, ['панель', 'панели', 'панелей'])
      }}&nbsp;в сети
    </span>
    <span
      class="admin-bar__item admin-bar__item--who"
      title="Кто открыл панель прямо сейчас: ники, введённые перед входом, или адреса устройств, как их видит этот сервер. Список живёт только здесь и никуда не отправляется."
    >
      <Users :size="13" />
      в панели:&nbsp;<strong>{{ who }}</strong>
    </span>
  </footer>
</template>

<style scoped>
.admin-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 16px;
  margin-top: 14px;
  padding: 7px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface-2);
  color: var(--muted);
  font-size: 12px;
}

.admin-bar__item {
  display: inline-flex;
  align-items: center;
  white-space: nowrap;
}

.admin-bar__item strong {
  color: var(--text-soft);
  font-weight: 600;
}

.admin-bar__item--who {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
