// Falla si las dependencias de producción tienen un aviso crítico que no esté en
// `.github/audit-exceptions.json` (o cuya excepción haya caducado).
// Uso: node scripts/audit-check.mjs
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';

const exceptionsFile = new URL('../.github/audit-exceptions.json', import.meta.url);
const exceptions = JSON.parse(readFileSync(exceptionsFile, 'utf8'));

const output = await new Promise((resolve) => {
  // `pnpm audit` termina en error cuando encuentra algo: lo que cuenta es el JSON.
  execFile(
    'pnpm',
    ['audit', '--prod', '--json'],
    { maxBuffer: 64 * 1024 * 1024 },
    (_error, stdout) => resolve(stdout),
  );
});

let report;
try {
  report = JSON.parse(output);
} catch {
  console.error('No se ha podido consultar los avisos (respuesta no válida):');
  console.error(String(output).slice(0, 2000));
  process.exit(2);
}
if (!report.advisories || !report.metadata) {
  console.error('Respuesta sin avisos ni resumen: ', JSON.stringify(report).slice(0, 2000));
  process.exit(2);
}

const today = new Date().toISOString().slice(0, 10);
const excepted = new Set(exceptions.filter((e) => e.until >= today).map((e) => e.id));
const critical = Object.values(report.advisories).filter((a) => a.severity === 'critical');
const failing = critical.filter((a) => !excepted.has(a.github_advisory_id));

console.log('Avisos por gravedad:', JSON.stringify(report.metadata.vulnerabilities));
for (const a of failing) {
  console.error(`CRÍTICO ${a.module_name} ${a.vulnerable_versions} ${a.url}`);
}
if (failing.length > 0) process.exit(1);
console.log(`Sin críticos nuevos (${critical.length} con excepción en vigor).`);
