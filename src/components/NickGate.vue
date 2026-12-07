<script setup lang="ts">
import { ref } from 'vue';
import { AudioLines } from '@lucide/vue';
import { saveNick } from '@/lib/nick';

const value = ref('');
const error = ref('');

function submit(): void {
  if (!saveNick(value.value)) {
    error.value = 'Ник — от 2 до 24 символов.';
    return;
  }
  error.value = '';
}
</script>

<template>
  <div class="centered">
    <div class="auth-card">
      <div class="row">
        <div class="brand-mark"><AudioLines :size="20" /></div>
        <div>
          <div class="brand-name">Alice Control Center</div>
          <div class="brand-sub">Знакомство</div>
        </div>
      </div>

      <div>
        <h1 style="font-size: 21px; font-weight: 720; letter-spacing: -0.02em">Как вас представить?</h1>
        <p class="muted" style="font-size: 12.5px; margin-top: 6px">
          Ник виден только владельцу панели — в списке тех, кто сейчас в панели. Больше он нигде не
          используется и не отправляется наружу.
        </p>
      </div>

      <form class="stack" style="gap: 12px" @submit.prevent="submit">
        <div class="field">
          <label for="acc-nick">Ник</label>
          <div class="input-group">
            <input
              id="acc-nick"
              v-model="value"
              class="input"
              type="text"
              maxlength="24"
              autocomplete="off"
              spellcheck="false"
              placeholder="Например, Кируша"
              autofocus
            />
          </div>
          <div v-if="error" class="alert alert--error" style="margin-top: 8px">{{ error }}</div>
        </div>
        <button class="btn btn--primary" type="submit">Войти в панель</button>
      </form>
    </div>
  </div>
</template>
