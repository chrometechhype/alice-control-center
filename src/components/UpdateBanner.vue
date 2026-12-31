<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { ArrowUpCircle, LoaderCircle, ShieldAlert, Snowflake, Sparkles, X } from '@lucide/vue';
import ConfirmDialog from './ConfirmDialog.vue';
import UpdateNotes from './UpdateNotes.vue';
import { formatBytes } from '@/lib/format';
import {
  dismissUpdate,
  installUpdate,
  isUpdateDismissed,
  loadUpdates,
  updateStore,
} from '@/lib/updates';

const hidden = ref(false);
const confirmOpen = ref(false);
let pollTimer: number | undefined;

const mandatory = computed(
  () => Boolean(updateStore.info?.mandatory && updateStore.info?.updateAvailable),
);

const visible = computed(
  () =>
    !hidden.value &&
    !mandatory.value &&
    Boolean(updateStore.info?.updateAvailable) &&
    !isUpdateDismissed() &&
    !updateStore.restarting,
);

const latest = computed(() => updateStore.info?.latestVersion ?? '');
const current = computed(() => updateStore.info?.currentVersion ?? '');
const isApk = computed(() => updateStore.info?.installKind === 'apk');
const highlights = computed(() => (updateStore.info?.highlights ?? []).slice(0, 5));
const summary = computed(() => {
  const [first, second] = updateStore.info?.highlights ?? [];
  if (!first) return 'Описание релиза — в диалоге установки.';
  return second ? `${first} Также: ${second}` : first;
});
const sizeLabel = computed(() => formatBytes(updateStore.info?.assetSizeBytes));
const releaseLink = computed(
  () =>
    updateStore.info?.releaseUrl ??
    `https://github.com/${updateStore.info?.repo ?? 'chrometechhype/alice-control-center'}/releases/latest`,
);

function closeForNow(): void {
  if (mandatory.value) return;
  hidden.value = true;
  dismissUpdate();
}

async function confirmInstall(): Promise<void> {
  confirmOpen.value = false;
  await installUpdate();
}

function onVisibilityChange(): void {
  if (document.visibilityState === 'visible') void loadUpdates(true);
}

onMounted(() => {
  void loadUpdates(true);
  pollTimer = window.setInterval(() => {
    if (document.visibilityState === 'visible') void loadUpdates(true);
  }, 5 * 60_000);
  document.addEventListener('visibilitychange', onVisibilityChange);
});

onUnmounted(() => {
  if (pollTimer) window.clearInterval(pollTimer);
  document.removeEventListener('visibilitychange', onVisibilityChange);
});
</script>

<template>
  <Teleport to="body">
    <div
      v-if="mandatory"
      class="mandatory-update"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="mandatory-update-title"
    >
      <div class="mandatory-update__card">
        <div class="mandatory-update__game">
          <span class="mandatory-update__game-icon" aria-hidden="true"><Snowflake :size="18" /></span>
          <div class="mandatory-update__game-text">
            <strong>В панели — новогодняя игра «Снежный тир»</strong>
            <span>
              90 секунд на меткость: снежинки, подарки, звёзды и уголь. После обновления загляните
              в раздел «Снежный тир» и разбейте пиньяту!
            </span>
          </div>
        </div>
        <span class="mandatory-update__icon"><ShieldAlert :size="26" /></span>
        <span class="mandatory-update__kicker">Обязательное обновление</span>
        <h2 id="mandatory-update-title">
          {{ updateStore.restarting ? `Устанавливаем ${latest}` : `Обновитесь до ${latest}` }}
        </h2>

        <template v-if="updateStore.restarting">
          <p class="mandatory-update__text">
            {{ updateStore.progress || 'Панель перезапускается. Это может занять до минуты…' }}
          </p>
          <span class="mandatory-update__loader"><LoaderCircle :size="18" class="spin" /> Установка…</span>
        </template>

        <template v-else>
          <p class="mandatory-update__text">
            Версия <strong>{{ current || 'панели' }}</strong> устарела и больше не поддерживается.
            Обновление обязательно — без него панель заблокирована.
          </p>
          <ul v-if="highlights.length" class="mandatory-update__list">
            <li v-for="(line, index) in highlights" :key="index">{{ line }}</li>
          </ul>
          <p v-if="updateStore.progress" class="mandatory-update__progress">{{ updateStore.progress }}</p>
          <p v-if="updateStore.error" class="mandatory-update__error">{{ updateStore.error }}</p>
          <button
            type="button"
            class="btn btn--primary btn--lg mandatory-update__btn"
            :disabled="updateStore.installing || !updateStore.info?.canInstall"
            @click="confirmOpen = true"
          >
            <LoaderCircle v-if="updateStore.installing" :size="16" class="spin" />
            <Sparkles v-else :size="16" />
            {{ updateStore.installing ? 'Скачиваем и проверяем…' : `Обновить до ${latest}` }}
            <template v-if="updateStore.info?.canInstall && sizeLabel !== '—'">
              · {{ sizeLabel }}
            </template>
          </button>
          <p v-if="!updateStore.info?.canInstall" class="mandatory-update__hint">
            {{ updateStore.info?.reason || 'Автоматическая установка недоступна — скачайте релиз вручную.' }}
          </p>
          <a
            class="mandatory-update__link"
            :href="releaseLink"
            target="_blank"
            rel="noopener"
          >
            Скачать релиз вручную
          </a>
        </template>
      </div>
    </div>
  </Teleport>

  <div v-if="updateStore.restarting && !mandatory" class="update-banner update-banner--busy">
    <span class="update-banner__icon"><LoaderCircle :size="18" class="spin" /></span>
    <div class="update-banner__text">
      <strong>Устанавливаем {{ latest }}</strong>
      <span>{{ updateStore.progress }}</span>
    </div>
  </div>

  <div v-else-if="visible" class="update-banner">
    <span class="update-banner__icon"><ArrowUpCircle :size="19" /></span>
    <div class="update-banner__text">
      <strong>{{ latest }} — доступно обновление{{ isApk ? ' (APK)' : '' }}</strong>
      <span>{{ summary }}</span>
    </div>
    <button type="button" class="btn btn--primary btn--sm" :disabled="updateStore.installing || !updateStore.info?.canInstall" @click="confirmOpen = true">
      <Sparkles :size="14" />
      {{ isApk ? 'Обновить APK' : 'Установить' }} · {{ sizeLabel }}
    </button>
    <button type="button" class="btn btn--ghost btn--icon btn--sm" title="Скрыть до следующего релиза" @click="closeForNow">
      <X :size="14" />
    </button>
  </div>

  <div v-if="updateStore.error && !updateStore.restarting && !mandatory" class="update-error">
    <span>{{ updateStore.error }}</span>
  </div>

  <ConfirmDialog
    :open="confirmOpen"
    :title="isApk ? `Обновить приложение до ${latest}?` : `Установить ${latest}?`"
    :message="isApk
      ? 'Панель скачает APK релиза, проверит его по SHA-256 и откроет системный установщик Android. Пароль, настройки и данные в panel-data/ сохранятся.'
      : 'Панель перезапустится. Настройки, история и бэкапы в data/ останутся на месте, а архив мы проверим по SHA-256 перед установкой.'"
    :confirm-label="isApk ? 'Скачать APK и установить' : 'Скачать и установить'"
    :danger="false"
    :busy="updateStore.installing"
    @cancel="confirmOpen = false"
    @confirm="confirmInstall"
  >
    <UpdateNotes />
  </ConfirmDialog>
</template>
