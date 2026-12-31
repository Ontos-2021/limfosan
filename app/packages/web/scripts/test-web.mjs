import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const cli = require.resolve('@playwright/test/cli');
const args = process.argv.slice(2);
const specialOptions = [
  '--ui',
  '--debug',
  '--help',
  '-h',
  '--list',
  '--version',
  '-V',
];
const singleRun = args.some(
  (arg) =>
    arg === '--project' ||
    arg.startsWith('--project=') ||
    specialOptions.some(
      (option) => arg === option || arg.startsWith(`${option}=`),
    ),
);

// Reiniciar el servidor entre proyectos evita que compartan el cupo de conexiones por IP.
// Mantener esta lista sincronizada con los proyectos de playwright.config.ts.
const projects = singleRun
  ? [null]
  : ['desktop-chromium', 'mobile-chromium', 'mobile-webkit'];
for (const project of projects) {
  const result = spawnSync(
    process.execPath,
    [cli, 'test', ...args, ...(project ? [`--project=${project}`] : [])],
    {
      stdio: 'inherit',
    },
  );
  if (result.error) throw result.error;
  if (result.signal) {
    process.kill(process.pid, result.signal);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}
