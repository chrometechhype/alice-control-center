import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'tools', 'station-mixer');
const outputDir = path.join(root, 'server', 'bin');
const targets = [
  { name: 'arm64', goarch: 'arm64', goarm: '' },
  { name: 'arm', goarch: 'arm', goarm: '7' },
  { name: 'amd64', goarch: 'amd64', goarm: '' },
];

fs.mkdirSync(outputDir, { recursive: true });

const tests = spawnSync('go', ['test', './...'], { cwd: source, encoding: 'utf8', stdio: 'pipe' });
if (tests.status !== 0) {
  process.stderr.write(tests.stdout ?? '');
  process.stderr.write(tests.stderr ?? '');
  throw new Error('go test для station-mixer не прошёл');
}
process.stdout.write(tests.stdout ?? '');

for (const target of targets) {
  const output = path.join(outputDir, `acc-mixer-linux-${target.name}`);
  const env = { ...process.env, GOOS: 'linux', GOARCH: target.goarch, CGO_ENABLED: '0' };
  if (target.goarm) env.GOARM = target.goarm;
  else delete env.GOARM;
  const run = spawnSync(
    'go',
    ['build', '-trimpath', '-ldflags', '-s -w', '-o', output, '.'],
    { cwd: source, encoding: 'utf8', env, stdio: 'pipe' },
  );
  if (run.status !== 0) {
    process.stderr.write(run.stdout ?? '');
    process.stderr.write(run.stderr ?? '');
    throw new Error(`go build ${target.goarch} не прошёл`);
  }
  const size = (fs.statSync(output).size / 1024).toFixed(0);
  console.log(`acc-mixer-linux-${target.name}: ${size} KiB`);
}
