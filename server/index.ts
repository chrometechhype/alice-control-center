import { createApp } from './app.ts';
import { initAutomation } from './automation.ts';
import { getSettings } from './config.ts';
import { connectionManager } from './connection.ts';
import { eventLog } from './events.ts';
import { setShutdownHandler } from './lifecycle.ts';
import { setListener, listenerInfo, rebindListener, startListening, stopListening } from './listener.ts';
import { migrateLegacyDataOnStartup } from './migrate.ts';
import { startPresence } from './presence.ts';
import { startGlobalPresence, stopGlobalPresence } from './globalPresence.ts';
import { initTimers, stopTimers } from './timers.ts';
import { startNewYear, stopNewYear } from './newYear.ts';
import { stopNewYearParty, warmNewYearPartyTrack } from './newYearParty.ts';
import { startWifiGuard, stopWifiGuard } from './wifiGuard.ts';

// Must run before the journal, scenarios and timers load their files from dataDir.
const migration = migrateLegacyDataOnStartup();
eventLog.init();
if (migration.migrated) {
  console.log(`[acc] ${migration.message}`);
  eventLog.append({
    level: 'info',
    module: 'system',
    operation: 'migrate-data',
    result: 'ok',
    message: migration.message,
    details: { source: migration.source, sourceVersion: migration.sourceVersion, files: migration.files },
  });
} else if (migration.reason === 'copy-failed' || migration.reason === 'invalid-legacy') {
  console.warn(`[acc] ${migration.message}`);
}
initAutomation();
startPresence();
initTimers();
startNewYear();
// Автоматический праздничный трек в 23:58:30 отключён: в полночь звучит только поздравление.
// WAV по-прежнему греется в фоне — он нужен для музыки «Снежного тира», запускаемой вручную.
warmNewYearPartyTrack();
startWifiGuard();

const { server } = createApp();
startGlobalPresence();
const port = Number(process.env.ACC_PORT ?? 8722);
const settings = getSettings();

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`[acc] порт ${port} уже занят. Запустите другой процесс или задайте ACC_PORT.`);
  } else {
    console.error('[acc] ошибка сервера:', error);
  }
  process.exit(1);
});

setListener(server, port);

startListening(settings.lanAccess ? '0.0.0.0' : '127.0.0.1')
  .then(() => {
    const info = listenerInfo();
    console.log('');
    console.log('  Alice Control Center 2.0 - backend');
    console.log(`  локально:  http://127.0.0.1:${port}`);
    if (info.host === '0.0.0.0') console.log('  LAN-доступ открыт (требуется токен)');
    console.log('');
    void connectionManager.init();
  })
  .catch((error) => {
    console.error('[acc] не удалось занять порт:', error);
    process.exit(1);
  });

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopNewYearParty();
  stopNewYear();
  stopTimers();
  stopWifiGuard();
  connectionManager.dispose();
  void Promise.allSettled([stopGlobalPresence(), stopListening()]).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};

setShutdownHandler(shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

export { rebindListener };
