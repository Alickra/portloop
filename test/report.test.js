import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { scanProject } from '../src/core/scan.js';
import { renderReport, escapeTableCell } from '../src/core/report.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MODERN_FIXTURE = path.join(REPO_ROOT, 'fixtures', 'modern-26.4-mod');
const LEGACY_FIXTURE = path.join(REPO_ROOT, 'fixtures', 'legacy-1.21-mod');

const FIXED_DATE = '2026-12-29';

function sections(markdown) {
  return [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
}

const SAMPLE_MIGRATION = {
  ok: true,
  root: 'C:/tmp/legacy-1.21-mod',
  target: '26.4',
  changes: [
    {
      file: 'build.gradle',
      kind: 'build',
      description: "Replace plugin id 'fabric-loom' with 'net.fabricmc.fabric-loom'",
      applied: true,
      line: 2,
    },
    {
      file: 'build.gradle',
      kind: 'build',
      description: 'Rename modImplementation -> implementation',
      applied: true,
      line: 20,
    },
    {
      file: 'src/main/java/com/example/legacymod/LegacyMod.java',
      kind: 'manual',
      description: 'Yarn-era vanilla names: replace ItemGroup with CreativeModeTab',
      applied: false,
    },
  ],
  filesChanged: ['build.gradle'],
  manual: [
    {
      file: 'src/main/java/com/example/legacymod/LegacyMod.java',
      line: 37,
      reason: 'Yarn-era vanilla names (ItemGroup, ItemStack) need manual replacement with CreativeModeTab / net.minecraft.world.item.ItemStack.',
    },
    {
      file: 'src/main/java/com/example/legacymod/LegacyMod.java',
      line: 44,
      reason: 'Check FabricCreativeInventoryScreen usage after renaming.',
    },
  ],
};

/* ------------------------------------------------------------------ *
 * Fixture-driven reports
 * ------------------------------------------------------------------ */

test('legacy report contains every required section and the key issue copy', () => {
  const scan = scanProject(LEGACY_FIXTURE);
  const md = renderReport(scan, null, { date: FIXED_DATE });

  // Title + date + target.
  assert.match(md, /^# PortLoop migration report — legacy-1\.21-mod$/m);
  assert.match(md, /^\*\*Date:\*\* 2026-12-29/m);
  assert.match(md, /^\*\*Target:\*\* Minecraft 26\.4/m);

  // All required top-level sections, in order.
  assert.deepEqual(sections(md), ['TL;DR', 'Project', 'Issues', 'Next steps']);

  // TL;DR has counts and readiness.
  const tldr = md.slice(md.indexOf('## TL;DR'), md.indexOf('## Project'));
  assert.match(tldr, /Ready to migrate:\*\* no/);
  assert.match(tldr, /Errors: \*\*32\*\*/);
  assert.match(tldr, /Warnings: \*\*5\*\*/);
  assert.match(tldr, /Info: \*\*0\*\*/);
  assert.match(tldr, /Total issues: \*\*37\*\*/);

  // Project table: MC / Loader / Loom / Gradle / Java / Mappings / mod id.
  const project = md.slice(md.indexOf('## Project'), md.indexOf('## Issues'));
  for (const row of [
    '| Minecraft | 1.21.11 |',
    '| Fabric Loader | 0.18.1 |',
    '| Loom | 1.14 |',
    '| Gradle wrapper | 8.14 |',
    '| Java | Java 21 |',
    '| Mappings | yarn |',
    '| Mod id | legacy-mod (${version}) |',
  ]) {
    assert.ok(project.includes(row), `missing project row ${row}`);
  }

  // Issues grouped by severity with file:line, why and fix.
  assert.match(md, /^### Errors \(32\)$/m);
  assert.match(md, /^### Warnings \(5\)$/m);
  assert.match(md, /- ✗ \*\*\[PL001\] build\.gradle:2\*\* — Legacy Loom plugin id 'fabric-loom' is not supported for Minecraft 26\.4; use 'net\.fabricmc\.fabric-loom'\./);
  assert.ok(md.includes('  - Fix: Use id \'net.fabricmc.fabric-loom\' version \'1.19.7\' in the plugins block.'));
  assert.match(md, /\[PL002\] build\.gradle:19/);
  assert.match(md, /\[PL003\] build\.gradle:34/);
  assert.match(md, /\[PL004\] gradle\/wrapper\/gradle-wrapper\.properties:3/);
  assert.match(md, /\[PL005\] gradle\.properties:7/);
  assert.match(md, /\[PL006\] build\.gradle:20/);
  assert.match(md, /\[PL007\] build\.gradle:50/);
  assert.match(md, /\[PL009\] src\/main\/resources\/fabric\.mod\.json:20/);
  assert.match(md, /\[PL010\] src\/main\/java\/com\/example\/legacymod\/LegacyMod\.java:5/);
  assert.match(md, /\[PL011\] src\/main\/java\/com\/example\/legacymod\/LegacyMod\.java:22/);
  assert.match(md, /\[PL012\] src\/main\/resources\/legacy-mod\.mixins\.json:4/);
  assert.match(md, /\[PL013\] src\/main\/resources\/legacymod\.accesswidener:1/);
  assert.match(md, /\[PL015\] src\/main\/resources\/fabric\.mod\.json:18/);
  assert.match(md, /\[PL016\] src\/main\/resources\/fabric\.mod\.json:17/);

  // Next steps: exact commands.
  const next = md.slice(md.indexOf('## Next steps'));
  assert.ok(next.includes('`portloop migrate'));
  assert.ok(next.includes('--target 26.4`'));
  assert.ok(next.includes('`portloop verify'));
  assert.ok(next.includes('`portloop scan'));
});

test('modern (clean) report says it is ready, has no severity groups and still has next steps', () => {
  const scan = scanProject(MODERN_FIXTURE);
  const md = renderReport(scan, null, { date: FIXED_DATE });

  assert.deepEqual(sections(md), ['TL;DR', 'Project', 'Issues', 'Next steps']);
  const tldr = md.slice(md.indexOf('## TL;DR'), md.indexOf('## Project'));
  assert.match(tldr, /Ready to migrate:\*\* yes/);
  assert.match(tldr, /Errors: \*\*0\*\*/);
  assert.match(tldr, /Warnings: \*\*0\*\*/);
  assert.match(tldr, /Total issues: \*\*0\*\*/);

  const issues = md.slice(md.indexOf('## Issues'), md.indexOf('## Next steps'));
  assert.equal(issues.includes('### Errors'), false);
  assert.equal(issues.includes('### Warnings'), false);
  assert.match(issues, /No compatibility issues detected/);

  const project = md.slice(md.indexOf('## Project'), md.indexOf('## Issues'));
  assert.ok(project.includes('| Minecraft | 26.4.1 |'));
  assert.ok(project.includes('| Java | Java 25 |'));
  assert.ok(project.includes('| Mappings | mojmap |'));
  assert.ok(project.includes('| Mod id | modern-mod (${version}) |'));

  const next = md.slice(md.indexOf('## Next steps'));
  assert.ok(next.includes('`portloop migrate'));
  assert.ok(next.includes('`portloop verify'));
  assert.ok(next.includes('--target 26.4`'));
});

test('migration result: renders changes table, manual checklist and migration-aware next steps', () => {
  const scan = scanProject(LEGACY_FIXTURE);
  const md = renderReport(scan, SAMPLE_MIGRATION, { date: FIXED_DATE });

  assert.deepEqual(sections(md), ['TL;DR', 'Project', 'Issues', 'Migration changes', 'Manual checklist', 'Next steps']);

  const changes = md.slice(md.indexOf('## Migration changes'), md.indexOf('## Manual checklist'));
  assert.ok(changes.includes('| File | Line | Kind | Change | Applied |'));
  assert.ok(changes.includes("| build.gradle | 2 | build | Replace plugin id 'fabric-loom' with 'net.fabricmc.fabric-loom' | yes |"));
  assert.ok(changes.includes('| build.gradle | 20 | build | Rename modImplementation -> implementation | yes |'));
  // manual-kind change is listed in the changes table without a line number
  assert.ok(changes.includes('| src/main/java/com/example/legacymod/LegacyMod.java |  | manual |'));

  const manual = md.slice(md.indexOf('## Manual checklist'), md.indexOf('## Next steps'));
  assert.ok(manual.includes('- [ ] `src/main/java/com/example/legacymod/LegacyMod.java:37` — Yarn-era vanilla names'));
  assert.ok(manual.includes('- [ ] `src/main/java/com/example/legacymod/LegacyMod.java:44` — Check FabricCreativeInventoryScreen usage'));
  assert.equal(manual.includes('- [x]'), false);

  const next = md.slice(md.indexOf('## Next steps'));
  assert.ok(next.includes('`portloop verify'));
  assert.ok(next.includes('`portloop migrate'));
  assert.ok(next.includes('--dry-run`'));
});

test('migration result with zero changes and zero manual items still renders both sections', () => {
  const scan = scanProject(MODERN_FIXTURE);
  const md = renderReport(
    scan,
    { ok: true, root: MODERN_FIXTURE, target: '26.4', changes: [], filesChanged: [], manual: [] },
    { date: FIXED_DATE },
  );

  assert.deepEqual(sections(md), ['TL;DR', 'Project', 'Issues', 'Migration changes', 'Manual checklist', 'Next steps']);
  assert.match(md, /No file changes were needed\./);
  assert.match(md, /No manual follow-up items\./);
});

test('migration manual falls back to kind === "manual" changes when `manual` is absent', () => {
  const scan = scanProject(LEGACY_FIXTURE);
  const migration = {
    ok: true,
    target: '26.4',
    changes: [SAMPLE_MIGRATION.changes[2]],
    filesChanged: [],
  };
  const md = renderReport(scan, migration, { date: FIXED_DATE });
  const manual = md.slice(md.indexOf('## Manual checklist'), md.indexOf('## Next steps'));
  assert.ok(manual.includes('Yarn-era vanilla names: replace ItemGroup with CreativeModeTab'));
});

/* ------------------------------------------------------------------ *
 * Determinism, escaping, robustness
 * ------------------------------------------------------------------ */

test('report is deterministic except for the date, and the date can be pinned', () => {
  const scan = scanProject(LEGACY_FIXTURE);
  const a = renderReport(scan, null, { date: '2026-12-29' });
  const b = renderReport(scan, null, { date: '2026-12-29' });
  assert.equal(a, b);

  const other = renderReport(scan, null, { date: '2027-01-01' });
  const withoutDate = (s) => s.replace(/^\*\*Date:\*\* .+$/m, '**Date:** <DATE>');
  assert.equal(withoutDate(a), withoutDate(other));

  // Without an explicit date the report still renders an ISO date.
  const live = renderReport(scan);
  assert.match(live, /^\*\*Date:\*\* \d{4}-\d{2}-\d{2}\s*$/m);
  assert.equal(withoutDate(a), withoutDate(live));
});

test('escapeTableCell escapes pipes and collapses newlines', () => {
  assert.equal(escapeTableCell('a | b'), 'a \\| b');
  assert.equal(escapeTableCell('line1\nline2'), 'line1 line2');
  assert.equal(escapeTableCell('a | b\nc | d'), 'a \\| b c \\| d');
  assert.equal(escapeTableCell(null), '');
  assert.equal(escapeTableCell(undefined), '');
});

test('pipes in issue messages and migration descriptions are escaped inside tables', () => {
  const scan = scanProject(LEGACY_FIXTURE);
  const padded = {
    ...scan,
    issues: [
      ...scan.issues,
      {
        id: 'PL999',
        severity: 'warn',
        category: 'build',
        message: 'constraint ">=0.18.1 || <0.20.0" has a pipe | and more',
        file: 'fabric.mod.json',
        line: 3,
        suggestion: 'Use ">=0.20.1"',
      },
    ],
    counts: { ...scan.counts, warn: scan.counts.warn + 1 },
  };
  const md = renderReport(
    padded,
    {
      ...SAMPLE_MIGRATION,
      changes: [
        {
          file: 'fabric.mod.json',
          kind: 'mod-json',
          description: 'Change "minecraft": "~1.21.11" | "~26.4"',
          applied: true,
          line: 18,
        },
      ],
    },
    { date: FIXED_DATE },
  );

  // Issue text outside a table is left intact.
  assert.ok(md.includes('has a pipe | and more'));
  // The changes table cell must escape the pipe so the row keeps 5 columns.
  const row = md.split('\n').find((line) => line.startsWith('| fabric.mod.json | 18 | mod-json |'));
  assert.ok(row, 'changes row missing');
  assert.ok(row.includes('\\|'), 'pipe not escaped in changes row');
  const cells = row.split(/(?<!\\)\|/).slice(1, -1);
  assert.equal(cells.length, 5, `expected 5 cells, got ${cells.length}: ${row}`);
});

test('project values with pipes are escaped in the project table', () => {
  const scan = scanProject(MODERN_FIXTURE);
  const weird = {
    ...scan,
    project: { ...scan.project, modVersion: '1.0.0 | beta', modId: 'weird|mod' },
  };
  const md = renderReport(weird, null, { date: FIXED_DATE });
  const row = md.split('\n').find((line) => line.startsWith('| Mod id |'));
  assert.equal(row, '| Mod id | weird\\|mod (1.0.0 \\| beta) |');
});

test('renderReport rejects a missing scan and tolerates partial scan objects', () => {
  assert.throws(() => renderReport(null), /scan must be a scanProject\(\) result/);
  assert.throws(() => renderReport(undefined), /scan must be a scanProject\(\) result/);
  assert.throws(() => renderReport('nope'), /scan must be a scanProject\(\) result/);

  const minimal = {
    root: null,
    target: '26.4',
    project: {},
    issues: [],
    counts: { error: 0, warn: 0, info: 0 },
    ok: true,
  };
  const md = renderReport(minimal, null, { date: FIXED_DATE });
  assert.deepEqual(sections(md), ['TL;DR', 'Project', 'Issues', 'Next steps']);
  assert.match(md, /Ready to migrate:\*\* yes/);
  assert.ok(md.includes('`portloop migrate <dir> --target 26.4`'));
});

test('invalid severity issues are still listed under Other', () => {
  const scan = scanProject(MODERN_FIXTURE);
  const odd = {
    ...scan,
    issues: [
      {
        id: 'PL998',
        severity: 'notice',
        category: 'build',
        message: 'Something noteworthy happened',
        file: 'build.gradle',
        line: 1,
        suggestion: 'Nothing to do',
      },
    ],
    counts: { error: 0, warn: 0, info: 1 },
  };
  const md = renderReport(odd, null, { date: FIXED_DATE });
  assert.match(md, /^### Other \(1\)$/m);
  assert.ok(md.includes('[PL998] build.gradle:1'));
});

test('summary counts mismatch falls back to computed counts (no undefined/NaN output)', () => {
  const scan = scanProject(LEGACY_FIXTURE);
  const broken = { ...scan, counts: undefined };
  const md = renderReport(broken, null, { date: FIXED_DATE });
  assert.match(md, new RegExp(`Errors: \\*\\*${scan.counts.error}\\*\\*`));
  assert.match(md, new RegExp(`Warnings: \\*\\*${scan.counts.warn}\\*\\*`));
  assert.equal(/NaN|undefined/.test(md), false);
});

test('paths with spaces or backslashes are quoted in printed commands', () => {
  const spaced = { ...scanProject(MODERN_FIXTURE), root: 'C:/Users/example/my mod' };
  const md = renderReport(spaced, null, { date: FIXED_DATE });
  assert.ok(md.includes('`portloop migrate "C:/Users/example/my mod" --target 26.4`'));
  assert.ok(md.includes('`portloop verify "C:/Users/example/my mod" --target 26.4`'));

  // The fixture root is quoted when it contains whitespace or backslashes.
  const win = renderReport(scanProject(MODERN_FIXTURE), null, { date: FIXED_DATE });
  assert.match(win, /`portloop migrate "?[^"`]*modern-26\.4-mod"? --target 26\.4`/);
});

test('a scan with a non-numeric target falls back to 26.4 in commands but keeps the label', () => {
  const scan = { ...scanProject(MODERN_FIXTURE), target: 'latest' };
  const md = renderReport(scan, null, { date: FIXED_DATE });
  assert.match(md, /^\*\*Target:\*\* Minecraft latest/m);
  assert.ok(md.includes('--target 26.4'));
});
