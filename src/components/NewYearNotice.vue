<script setup lang="ts">
import { computed, ref } from 'vue';
import { RouterLink, useRoute } from 'vue-router';
import { ArrowRight, Snowflake, X } from '@lucide/vue';

const DISMISS_KEY = 'acc-snowdown-notice-v1';

function dismissedBefore(): boolean {
  try {
    return globalThis.localStorage?.getItem(DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

const route = useRoute();
const dismissed = ref(dismissedBefore());
const visible = computed(() => !dismissed.value && !route.path.startsWith('/snowdown'));

function dismiss(): void {
  dismissed.value = true;
  try {
    globalThis.localStorage?.setItem(DISMISS_KEY, '1');
  } catch {
    // Приватный режим: уведомление скроется до перезагрузки.
  }
}
</script>

<template>
  <aside v-if="visible" class="snowdown-notice" aria-label="Новогодняя игра «Снежный тир»">
    <span class="snowdown-notice__icon" aria-hidden="true"><Snowflake :size="18" /></span>
    <div class="snowdown-notice__text">
      <strong>Новогодняя игра «Снежный тир»</strong>
      <span>90 секунд на меткость: снежинки, подарки, звёзды и уголь. Попробуйте побить рекорд!</span>
    </div>
    <RouterLink to="/snowdown" class="btn btn--primary btn--sm snowdown-notice__cta">
      Играть
      <ArrowRight :size="14" />
    </RouterLink>
    <button
      type="button"
      class="btn btn--ghost btn--icon btn--sm"
      title="Скрыть уведомление"
      aria-label="Скрыть уведомление об игре"
      @click="dismiss"
    >
      <X :size="14" />
    </button>
  </aside>
</template>

<style scoped>
.snowdown-notice {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 12px 24px 0;
  padding: 12px 14px;
  border-radius: 24px;
  border: 1px solid color-mix(in srgb, var(--primary) 26%, var(--line));
  background:
    radial-gradient(340px 120px at 0% 0%, color-mix(in srgb, var(--primary) 16%, transparent), transparent 70%),
    linear-gradient(110deg, color-mix(in srgb, var(--surface-2) 70%, var(--surface)), var(--surface));
  color: var(--text);
}

.snowdown-notice__icon {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 38px;
  height: 38px;
  border-radius: 13px;
  background: color-mix(in srgb, var(--primary) 16%, var(--surface-2));
  color: var(--primary);
}

.snowdown-notice__text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.snowdown-notice__text strong {
  font-size: 13px;
  font-weight: 760;
  letter-spacing: -0.01em;
}

.snowdown-notice__text span {
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.45;
}

.snowdown-notice__cta {
  flex: none;
  gap: 5px;
  text-decoration: none;
}

@media (max-width: 720px) {
  .snowdown-notice {
    flex-wrap: wrap;
    margin: 10px 14px 0;
    padding: 12px;
    gap: 10px;
  }

  .snowdown-notice__text {
    flex-basis: calc(100% - 52px);
  }

  .snowdown-notice__cta {
    flex: 1;
    justify-content: center;
  }
}
</style>
