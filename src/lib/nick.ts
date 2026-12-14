import { ref } from 'vue';

/**
 * Ник посетителя панели: спрашивается один раз перед входом, живёт в localStorage и уходит на сервер
 * параметром WebSocket-адреса, чтобы владелец видел в админ-полоске, кто сейчас в панели. Ничего
 * секретного — только отображаемое имя.
 */
const KEY = 'acc-nick-v1';

function readStoredNick(): string {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) ?? '' : '';
  } catch {
    // Доступ к localStorage может быть запрещён политикой браузера — панель должна открыться без ника.
    return '';
  }
}

const trimmed = readStoredNick().trim();

export const nick = ref<string>(trimmed.length >= 2 && trimmed.length <= 24 ? trimmed : '');

export function saveNick(value: string): string {
  const clean = value.trim().slice(0, 24);
  if (clean.length < 2) return '';
  nick.value = clean;
  try {
    localStorage.setItem(KEY, clean);
  } catch {
    // Приватный режим или забитый localStorage — ник просто не переживёт перезагрузку.
  }
  return clean;
}
