import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const apkDir = path.join(root, 'mobile', 'android', 'app', 'build', 'outputs', 'apk', 'release');
const releaseDir = path.join(root, 'release');

if (!fs.existsSync(apkDir)) {
  throw new Error(`Нет каталога сборки APK: ${apkDir}. Сначала выполните ./gradlew assembleRelease в mobile/android.`);
}

const names = fs.readdirSync(apkDir).filter((name) => name.endsWith('.apk'));
const findApk = (pattern) => names.find((name) => pattern.test(name) && !name.includes('unsigned'));
const arm64 = findApk(/arm64|aarch64/i);
const armv7 = findApk(/armv7|armeabi/i);
if (!arm64 || !armv7) {
  throw new Error(
    `Найдены не все подписанные APK в ${apkDir}: ${names.join(', ') || 'пусто'}. Нужны arm64-v8a и armeabi-v7a.`,
  );
}

fs.mkdirSync(releaseDir, { recursive: true });
const outputs = [];
for (const [source, suffix] of [
  [arm64, 'arm64'],
  [armv7, 'armv7'],
]) {
  const sourcePath = path.join(apkDir, source);
  const targetName = `Alice-Control-Center-${version}-${suffix}.apk`;
  const targetPath = path.join(releaseDir, targetName);
  fs.copyFileSync(sourcePath, targetPath);
  const digest = crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex');
  fs.writeFileSync(`${targetPath}.sha256`, `${digest}  ${targetName}\n`);
  outputs.push({ file: targetName, digest, sizeMb: (fs.statSync(targetPath).size / 1024 / 1024).toFixed(1) });
}

for (const item of outputs) {
  console.log(`APK: release/${item.file} (${item.sizeMb} MB)`);
  console.log(`SHA-256: ${item.digest}`);
}
