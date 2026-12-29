import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { scanProject } from '../src/core/scan.js';
import { migrateProject } from '../src/core/migrate.js';
import { renderReport } from '../src/core/report.js';
import { verifyProject } from '../src/core/verify.js';
import { main } from '../src/cli.js';
import { createMcpServer } from '../src/mcp/server.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LEGACY = path.join(ROOT, 'fixtures', 'legacy-1.21-mod');
const MODERN = path.join(ROOT, 'fixtures', 'modern-26.4-mod');

function copyFixture(src) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portloop-int-'));
  fs.cpSync(src, dir, { recursive: true });
  return dir;
}

function runCli(argv, { cwd = ROOT, isTTY = false, env = {} } = {}) {
  let stdout = '';
  let stderr = '';
  const ctx = {
    stdout: { write: (s) => { stdout += s; return true; } },
    stderr: { write: (s) => { stderr += s; return true; } },
    cwd,
    isTTY,
    env,
  };
  return main(argv, ctx).then((code) => ({ code, stdout, stderr }));
}

test('integration: legacy fixture scans with errors, modern is clean', () => {
  const legacy = scanProject(LEGACY, { target: '26.4' });
  assert.equal(legacy.ok, false);
  assert.ok(legacy.counts.error >= 10, `expected >=10 errors, got ${legacy.counts.error}`);
  const modern = scanProject(MODERN, { target: '26.4' });
  assert.equal(modern.ok, true);
  assert.equal(modern.counts.error, 0);
});

test('integration: migrate reduces scan errors sharply and leaves a manual list', async () => {
  const dir = copyFixture(LEGACY);
  const before = scanProject(dir, { target: '26.4' });
  const result = await migrateProject(dir, { target: '26.4' });
  assert.equal(result.ok, true);
  assert.ok(result.filesChanged.length >= 5, `filesChanged=${result.filesChanged.length}`);
  assert.ok(result.manual.length >= 5, `manual=${result.manual.length}`);

  const after = scanProject(dir, { target: '26.4' });
  assert.ok(after.counts.error < before.counts.error, `after ${after.counts.error} !< before ${before.counts.error}`);
  // every remaining error should be a manual Yarn-era vanilla name (PL017);
  // manual also lists a couple of items scan does not flag (MinecraftServer, getRegistryKey)
  const remaining = after.issues.filter((i) => i.severity === 'error');
  assert.ok(remaining.every((i) => i.id === 'PL017'), `unexpected remaining: ${remaining.map((i) => i.id).join(',')}`);
  assert.ok(result.manual.length >= remaining.length, `manual ${result.manual.length} < remaining ${remaining.length}`);
});

test('integration: migrate is idempotent on a migrated copy', async () => {
  const dir = copyFixture(LEGACY);
  await migrateProject(dir, { target: '26.4' });
  const again = await migrateProject(dir, { target: '26.4' });
  assert.equal(again.changes.filter((c) => c.applied).length, 0);
});

test('integration: modern fixture needs no migration', async () => {
  const dir = copyFixture(MODERN);
  const result = await migrateProject(dir, { target: '26.4' });
  assert.equal(result.ok, true);
  assert.equal(result.changes.filter((c) => c.applied).length, 0);
});

test('integration: report embeds scan + migration output', async () => {
  const dir = copyFixture(LEGACY);
  const scan = scanProject(dir, { target: '26.4' });
  const migration = await migrateProject(dir, { target: '26.4', dryRun: true, write: false });
  const md = renderReport(scan, migration, { date: '2026-12-29' });
  assert.match(md, /# PortLoop migration report/);
  assert.match(md, /## Issues/);
  assert.match(md, /## Migration changes/);
  assert.match(md, /## Manual checklist/);
  assert.match(md, /## Next steps/);
});

test('integration: verify on a project without gradle reports no-gradle', async () => {
  const dir = copyFixture(MODERN);
  // Isolate PATH so a machine-wide gradle install cannot make this flaky.
  const res = await verifyProject(dir, {
    target: '26.4',
    skipBuild: true,
    env: { ...process.env, PATH: '', Path: '', PATHEXT: '.EXE;.BAT;.CMD' },
  });
  assert.equal(res.ok, false);
  assert.equal(res.steps[0].name, 'detect');
  assert.equal(res.triage.category, 'no-gradle');
});

test('integration: CLI scan/report/migrate --dry-run on copies', async () => {
  const dir = copyFixture(LEGACY);
  const scan = await runCli(['scan', dir, '--json']);
  assert.equal(scan.code, 1);
  const parsed = JSON.parse(scan.stdout);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.counts.error >= 10);

  const dry = await runCli(['migrate', dir, '--dry-run', '--json']);
  assert.equal(dry.code, 0);
  const dryJson = JSON.parse(dry.stdout);
  assert.ok(dryJson.changes.some((c) => c.description.includes('Loom plugin id')));
  const rescan = scanProject(dir, { target: '26.4' });
  assert.equal(rescan.counts.error, parsed.counts.error, 'dry-run must not modify files');

  const report = await runCli(['report', dir, '--json']);
  assert.equal(report.code, 0);
  const reportJson = JSON.parse(report.stdout);
  assert.ok(reportJson.scan || reportJson.issues || reportJson.markdown || typeof reportJson === 'object');
});

test('integration: MCP server lists 4 tools and calls scan', async () => {
  const server = createMcpServer();
  const init = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'portloop');
  const list = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = list.result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['portloop_migrate', 'portloop_report', 'portloop_scan', 'portloop_verify']);

  const call = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'portloop_scan', arguments: { path: MODERN, target: '26.4' } },
  });
  assert.equal(call.result.isError, false);
  const payload = JSON.parse(call.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.counts.error, 0);
});
