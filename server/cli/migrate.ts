import fs from 'node:fs';
import path from 'node:path';
import { dataDir, projectRoot } from '../config.ts';
import { migrateLegacyData } from '../migrate.ts';

/**
 * Manual data import from a v1 installation or data folder:
 *   npm run migrate -- "C:\path\to\alice-control-center"
 *   npm run migrate -- "C:\path\to\old\data" --force
 * Without arguments it runs the same auto-detection the server performs on startup.
 * Stop the panel before running — the server reads these files at startup.
 */
const args = process.argv.slice(2);
let source: string | null = null;
let force = false;
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--force') {
    force = true;
  } else if (arg === '--from') {
    source = args[i + 1] ?? null;
    i += 1;
  } else if (!arg.startsWith('-')) {
    source = arg;
  }
}

if (source) {
  const resolved = path.resolve(source);
  if (!fs.existsSync(resolved)) {
    console.error(`[acc] путь не найден: ${resolved}`);
    process.exit(1);
  }
}

let backupDir: string | null = null;
if (force && fs.existsSync(path.join(dataDir, 'config.json'))) {
  backupDir = `${dataDir}.before-migration-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.cpSync(dataDir, backupDir, { recursive: true });
  console.log(`[acc] текущие данные сохранены в ${backupDir}`);
}

const result = migrateLegacyData({
  targetDataDir: dataDir,
  projectRoot,
  source,
  allowConfigured: force,
});

console.log(result.message);
if (result.source) console.log(`[acc] источник: ${result.source}${result.sourceVersion ? ` (${result.sourceVersion})` : ''}`);
if (result.reason === 'migrated') {
  console.log('[acc] готово. Запустите панель заново.');
} else if (result.reason === 'already-configured') {
  console.log('[acc] чтобы заменить текущие данные старыми, добавьте --force (текущие будут сохранены рядом).');
} else if (result.reason === 'already-migrated') {
  console.log('[acc] чтобы перенести данные ещё раз, добавьте --force (текущие будут сохранены рядом).');
  process.exitCode = 1;
} else if (result.reason !== 'no-legacy') {
  process.exitCode = 1;
} else if (source) {
  process.exitCode = 1;
}
