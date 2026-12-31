<script setup lang="ts">
import { buildSnowflakes, snowflakeStyle } from '@/lib/snow';

const flakes = buildSnowflakes();
const crystalArms = [0, 60, 120, 180, 240, 300];
</script>

<template>
  <div class="snow-layer" aria-hidden="true">
    <svg class="snow-defs" width="0" height="0" focusable="false">
      <defs>
        <symbol id="snow-crystal-a" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">
            <g v-for="angle in crystalArms" :key="angle" :transform="`rotate(${angle} 32 32)`">
              <path d="M32 32V5" />
              <path d="M32 17 25.5 10.5M32 17 38.5 10.5" />
              <path d="M32 25 27 20M32 25 37 20" />
              <path d="M32 11 28.6 7.6M32 11 35.4 7.6" />
            </g>
            <path d="M32 27.4 36 29.7V34.3L32 36.6 28 34.3V29.7Z" fill="currentColor" stroke="none" />
          </g>
        </symbol>
        <symbol id="snow-crystal-b" viewBox="0 0 64 64">
          <g fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round">
            <g v-for="angle in crystalArms" :key="angle" :transform="`rotate(${angle} 32 32)`">
              <path d="M32 32V6" />
              <path d="M32 19 25 12M32 19 39 12" />
              <path d="M32 27 27.5 22.5M32 27 36.5 22.5" />
            </g>
            <path d="M32 22 40.7 27V37L32 42 23.3 37V27Z" />
            <circle cx="32" cy="32" r="3.4" fill="currentColor" stroke="none" />
          </g>
        </symbol>
      </defs>
    </svg>
    <span
      v-for="flake in flakes"
      :key="flake.id"
      class="snowflake"
      :class="`snowflake--${flake.kind}`"
      :style="snowflakeStyle(flake)"
    >
      <span class="snowflake__sway">
        <svg
          v-if="flake.kind === 'crystal'"
          class="snowflake__shape snowflake__crystal"
          viewBox="0 0 64 64"
          aria-hidden="true"
        >
          <use :href="`#${flake.symbol}`" width="64" height="64" />
        </svg>
        <span v-else class="snowflake__shape"></span>
      </span>
    </span>
  </div>
</template>
