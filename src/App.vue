<script setup lang="ts">
import { computed, onMounted, watchEffect } from 'vue';
import { AudioLines, LoaderCircle } from '@lucide/vue';
import AppShell from './components/AppShell.vue';
import WelcomeDialog from './components/WelcomeDialog.vue';
import NickGate from './components/NickGate.vue';
import LoginView from './views/LoginView.vue';
import { detectDeviceVisual, LITE2_COLORS, stationLook, stationLookPicked } from './lib/deviceVisual';
import { MATERIAL_BLUE_SEED, applyMaterialScheme, buildMaterialScheme } from './lib/materialYou';
import { nick } from './lib/nick';
import { initStore, store } from './lib/store';

const visual = computed(() => detectDeviceVisual(store.info));
const accent = computed(() => {
  const current = visual.value;
  // The blue column is the canonical Material 3 seed until the person explicitly picks
  // another Lite 2 body colour; after that the same seed pipeline regenerates all roles.
  if (current.kind === 'lite2') {
    return stationLookPicked.value ? current.accent : MATERIAL_BLUE_SEED;
  }
  if (current.kind === 'generic') {
    if (!store.info && stationLookPicked.value) {
      return LITE2_COLORS.find((item) => item.id === stationLook.value.color)?.hex ?? MATERIAL_BLUE_SEED;
    }
    return MATERIAL_BLUE_SEED;
  }
  return current.accent;
});

watchEffect(
  () => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    const dark = store.theme === 'dark';
    root.setAttribute('data-station-accent', visual.value.kind);
    root.style.setProperty('--station-accent', accent.value);
    root.style.setProperty('--station-accent-soft', visual.value.accentSoft);
    // Material You: derive every colour role from the station accent seed.
    const scheme = buildMaterialScheme(accent.value, dark);
    applyMaterialScheme(root, scheme);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', scheme.roles.surface);
  },
  { flush: 'post' },
);

onMounted(() => {
  void initStore();
});
</script>

<template>
  <div v-if="!store.booted" class="centered">
    <div class="splash">
      <div class="brand-mark"><AudioLines :size="20" /></div>
      <div>
        <div class="brand-name">Alice Control Center</div>
        <div class="muted" style="font-size: 12px">Проверка доступа к backend…</div>
      </div>
      <LoaderCircle :size="18" class="spin muted" />
    </div>
  </div>
  <LoginView v-else-if="!store.auth.authenticated" />
  <NickGate v-else-if="!nick" />
  <template v-else>
    <AppShell />
    <WelcomeDialog />
  </template>
</template>
