/**
 * Идентификатор устройства/профиля браузера для списка «кто в панели». Живёт в localStorage:
 * вкладки одного браузера делят его и считаются одним устройством, а два профиля на одном
 * компьютере или два устройства за одним NAT получают разные id и не схлопываются в одного
 * зрителя, как это было при группировке только по IP.
 */
const KEY = 'acc-client-v1';
const VALID = /^[A-Za-z0-9_-]{8,40}$/;

function randomId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '').slice(0, 24);
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    // crypto может быть недоступен в старом WebView — падаем на время+случайность ниже.
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`.slice(0, 24);
}

function readOrCreate(): string {
  try {
    if (typeof localStorage !== 'undefined') {
      const stored = localStorage.getItem(KEY);
      if (stored && VALID.test(stored)) return stored;
      const created = randomId();
      localStorage.setItem(KEY, created);
      return created;
    }
  } catch {
    // Приватный режим или запрет storage: id проживёт до перезагрузки страницы.
  }
  return randomId();
}

export const clientId = readOrCreate();
