<script setup lang="ts">
import { Snowflake } from '@lucide/vue';
import NewYearGame from '@/components/NewYearGame.vue';
</script>

<template>
  <div class="page">
    <div class="page-head">
      <div>
        <h1>Снежный тир</h1>
        <p>
          Новогодняя мини-игра на 90 секунд: снежинки, подарки, звёзды и уголь. Раунд можно начать
          в любой момент и переиграть сколько угодно раз — в конце Алиса объявит финал на станции.
        </p>
      </div>
      <div class="page-head__actions">
        <span class="snowdown-badge">
          <Snowflake :size="15" />
          Доступно круглый год
        </span>
      </div>
    </div>

    <NewYearGame />
  </div>
</template>

<style scoped>
.snowdown-badge {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 13px;
  border-radius: 999px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-soft, #3a4457);
  background: var(--surface-2, #f4f6fa);
  border: 1px solid var(--line, #e0e5ee);
}
</style>
