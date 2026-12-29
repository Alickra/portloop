import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { main } from '../src/cli.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN = path.join(ROOT, 'bin', 'portloop.js');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function captureStream({ isTTY = false } = {}) {
  const chunks = [];
  return {
    isTTY,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    get text() {
      return chunks.join('');
    },
  };
}

async function runCli(argv, { cwd = ROOT, deps, isTTY = false, env = {} } = {}) {
  const stdout = captureStream({ isTTY });
  const stderr = captureStream();
  const code = await main(argv, { stdout, stderr, cwd, deps, isTTY, env });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

function makeTempDir(prefix = 'portloop-cli-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort cleanup
  }
}

function parseJsonOnly(text) {
  let parsed;
  assert.doesNotThrow(() => {
    parsed = JSON.parse(text);
  }, `stdout was not pure JSON:\n${text}`);
  return parsed;
}

function runBin(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end();
  });
}

const CLEAN_SCAN = {
  root: '/fake/modern',
  target: '26.4',
  project: {
    minecraftVersion: '26.4.1',
    loaderVersion: '0.20.1',
    loomVersion: '1.19.7',
    gradleVersion: '9.8.0',
    mappings: 'mojmap',
    hasYarn: false,
    modId: 'modern-mod',
    modVersion: '1.0.0',
    javaRelease: 25,
  },
  issues: [],
  counts: { error: 0, warn: 0, info: 0 },
  ok: true,
};

const LEGACY_SCAN = {
  root: '/fake/legacy',
  target: '26.4',
  project: {
    minecraftVersion: '1.21.11',
    loaderVersion: '0.18.1',
    loomVersion: '1.14.10',
    gradleVersion: '8.14',
    mappings: 'yarn',
    hasYarn: true,
    modId: 'legacy-mod',
    modVersion: '1.0.0',
    javaRelease: 21,
  },
  issues: [
    {
      id: 'PL001',
      severity: 'error',
      category: 'build',
      message: 'Legacy Loom plugin id',
      file: 'build.gradle',
      line: 2,
      suggestion: "Use id 'net.fabricmc.fabric-loom'",
    },
    {
      id: 'PL004',
      severity: 'warn',
      category: 'mappings',
      message: 'Yarn mappings still configured',
      file: 'gradle.properties',
      line: 5,
    },
    {
      id: 'PL009',
      severity: 'info',
      category: 'java',
      message: 'Java 21 detected',
    },
  ],
  counts: { error: 1, warn: 1, info: 1 },
  ok: false,
};

const MIGRATION = {
  ok: true,
  root: '/fake/legacy',
  target: '26.4',
  changes: [
    {
      file: 'build.gradle',
      kind: 'build',
      description: "plugins id -> net.fabricmc.fabric-loom",
      applied: true,
      line: 2,
    },
    {
      file: 'gradle.properties',
      kind: 'properties',
      description: 'minecraft_version = 26.4',
      applied: false,
      line: 5,
    },
  ],
  filesChanged: ['build.gradle'],
  manual: [
    {
      file: 'src/main/java/com/example/legacymod/LegacyMod.java',
      line: 12,
      reason: 'MinecraftClient is Yarn-era; map manually',
    },
  ],
};

const VERIFY_OK = {
  ok: true,
  target: '26.4',
  root: '/fake/legacy',
  steps: [
    { name: 'detect', ok: true, command: 'gradlew.bat', exitCode: 0, durationMs: 4, outputTail: '' },
    {
      name: 'build',
      ok: true,
      command: 'gradlew.bat build --no-daemon',
      exitCode: 0,
      durationMs: 1500,
      outputTail: 'BUILD SUCCESSFUL',
    },
  ],
  triage: null,
};

const VERIFY_FAIL = {
  ok: false,
  target: '26.4',
  root: '/fake/legacy',
  steps: [
    { name: 'detect', ok: true, command: 'gradlew.bat', exitCode: 0, durationMs: 3, outputTail: '' },
    {
      name: 'build',
      ok: false,
      command: 'gradlew.bat build --no-daemon',
      exitCode: 1,
      durationMs: 2000,
      outputTail: 'src/main/java/com/example/Foo.java:12: error: cannot find symbol\n2 errors',
    },
  ],
  triage: {
    category: 'compile',
    summary: 'Java compilation failed (2 errors)',
    hints: ['A Fabric API rename may still be needed', 'Check imports for Yarn-era class names'],
    locations: [
      {
        file: 'src/main/java/com/example/Foo.java',
        line: 12,
        message: 'cannot find symbol',
      },
    ],
  },
};

/* ------------------------------------------------------------------ */
/* Help, version, usage errors                                         */
/* ------------------------------------------------------------------ */

test('--help prints usage, commands and options with exit 0', async () => {
  for (const arg of ['--help', '-h']) {
    const res = await runCli([arg]);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.match(res.stdout, /Usage:/);
    assert.match(res.stdout, /portloop scan <dir>/);
    assert.match(res.stdout, /portloop migrate <dir>/);
    assert.match(res.stdout, /portloop verify <dir>/);
    assert.match(res.stdout, /portloop report <dir>/);
    assert.match(res.stdout, /portloop mcp/);
    assert.match(res.stdout, /--target/);
    assert.match(res.stdout, /--json/);
    assert.match(res.stdout, /--dry-run/);
  }
});

test('per-command help works via <command> --help and help <command>', async () => {
  const scanHelp = await runCli(['scan', '--help']);
  assert.equal(scanHelp.code, 0);
  assert.equal(scanHelp.stderr, '');
  assert.match(scanHelp.stdout, /portloop scan/);
  assert.match(scanHelp.stdout, /--json/);

  const verifyHelp = await runCli(['help', 'verify']);
  assert.equal(verifyHelp.code, 0);
  assert.match(verifyHelp.stdout, /--timeout <sec>/);
  assert.match(verifyHelp.stdout, /--skip-build/);
  assert.match(verifyHelp.stdout, /--run-gametest/);

  const reportHelp = await runCli(['report', '-h']);
  assert.equal(reportHelp.code, 0);
  assert.match(reportHelp.stdout, /--out <file>/);

  const mcpHelp = await runCli(['mcp', '--help']);
  assert.equal(mcpHelp.code, 0);
  assert.match(mcpHelp.stdout, /portloop_scan/);
});

test('--version and -v print exactly the package.json version', async () => {
  for (const arg of ['--version', '-v']) {
    const res = await runCli([arg]);
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.equal(res.stdout, `${PKG.version}\n`);
  }
});

test('missing command or unknown command is a usage error (exit 2)', async () => {
  const noArgs = await runCli([]);
  assert.equal(noArgs.code, 2);
  assert.equal(noArgs.stdout, '');
  assert.match(noArgs.stderr, /Missing command/);

  const unknown = await runCli(['frobnicate']);
  assert.equal(unknown.code, 2);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /Unknown command: 'frobnicate'/);

  const unknownHelp = await runCli(['help', 'frobnicate']);
  assert.equal(unknownHelp.code, 2);
  assert.match(unknownHelp.stderr, /Unknown command/);

  const leadingDash = await runCli(['--bogus']);
  assert.equal(leadingDash.code, 2);
  assert.match(leadingDash.stderr, /Unknown option: --bogus/);
});

test('usage errors: missing dir, extra args, unknown option, missing option value', async () => {
  const missing = await runCli(['scan']);
  assert.equal(missing.code, 2);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /Missing required argument: <dir>/);

  const extra = await runCli(['scan', 'a', 'b']);
  assert.equal(extra.code, 2);
  assert.match(extra.stderr, /Unexpected argument: 'b'/);

  const badOption = await runCli(['scan', 'some-dir', '--bogus']);
  assert.equal(badOption.code, 2);
  assert.match(badOption.stderr, /Unknown option for 'scan': --bogus/);

  const missingValue = await runCli(['scan', 'some-dir', '--target']);
  assert.equal(missingValue.code, 2);
  assert.match(missingValue.stderr, /Option --target requires a value/);

  const flagAsValue = await runCli(['scan', 'some-dir', '--target', '--json']);
  assert.equal(flagAsValue.code, 2);
  assert.match(flagAsValue.stderr, /Option --target requires a value/);

  const boolWithValue = await runCli(['migrate', 'some-dir', '--dry-run=yes']);
  assert.equal(boolWithValue.code, 2);
  assert.match(boolWithValue.stderr, /does not take a value/);

  const mcpExtra = await runCli(['mcp', 'extra']);
  assert.equal(mcpExtra.code, 2);
  assert.match(mcpExtra.stderr, /Unexpected argument: 'extra'/);

  const unknownShort = await runCli(['scan', '-x']);
  assert.equal(unknownShort.code, 2);
  assert.match(unknownShort.stderr, /Unknown option for 'scan': -x/);
});

test('unknown target and invalid timeout are usage errors', async () => {
  const badTarget = await runCli(['scan', 'some-dir', '--target', '9.9']);
  assert.equal(badTarget.code, 2);
  assert.match(badTarget.stderr, /Unknown target version: '9\.9'/);
  assert.match(badTarget.stderr, /26\.4/);

  for (const value of ['abc', '0', '-5', 'NaN']) {
    const res = await runCli(['verify', 'some-dir', `--timeout=${value}`]);
    assert.equal(res.code, 2, `--timeout ${value} should be rejected`);
    assert.match(res.stderr, /Invalid timeout/);
  }
});

test('missing or non-directory <dir> is a usage error', async () => {
  const tmp = makeTempDir();
  try {
    const missing = await runCli(['scan', path.join(tmp, 'does-not-exist')]);
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Directory not found/);

    const file = path.join(tmp, 'not-a-dir.txt');
    fs.writeFileSync(file, 'hello');
    const notDir = await runCli(['scan', file]);
    assert.equal(notDir.code, 2);
    assert.match(notDir.stderr, /Not a directory/);
  } finally {
    rmDir(tmp);
  }
});

test('--json usage errors emit pure JSON on stdout and diagnostics on stderr', async () => {
  const res = await runCli(['scan', 'no-such-dir-xyz', '--json']);
  assert.equal(res.code, 2);
  const json = parseJsonOnly(res.stdout);
  assert.equal(json.ok, false);
  assert.match(json.error, /Directory not found/);
  assert.match(res.stderr, /Error: Directory not found/);

  const badTarget = await runCli(['migrate', '.', '--target', 'nope', '--json']);
  assert.equal(badTarget.code, 2);
  const parsed = parseJsonOnly(badTarget.stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /Unknown target version/);
});

/* ------------------------------------------------------------------ */
/* scan                                                                */
/* ------------------------------------------------------------------ */

test('scan calls scanProject with resolved root and target, exits 0 when clean', async () => {
  const tmp = makeTempDir('portloop cli ');
  try {
    const calls = [];
    const deps = {
      scanProject(root, options) {
        calls.push({ root, options });
        return { ...CLEAN_SCAN, root, target: options.target };
      },
    };
    const dirArg = path.join(tmp, 'my mod');
    fs.mkdirSync(dirArg);
    const res = await runCli(['scan', dirArg, '--target', '26.2', '--json'], { deps });
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].root, path.resolve(dirArg));
    assert.deepEqual(calls[0].options, { target: '26.2' });
    const json = parseJsonOnly(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.target, '26.2');
  } finally {
    rmDir(tmp);
  }
});

test('scan defaults to target 26.4 and resolves relative directories against cwd', async () => {
  const tmp = makeTempDir();
  try {
    fs.mkdirSync(path.join(tmp, 'mod dir'));
    const calls = [];
    const deps = {
      scanProject(root, options) {
        calls.push({ root, options });
        return CLEAN_SCAN;
      },
    };
    const res = await runCli(['scan', 'mod dir', '--json'], { cwd: tmp, deps });
    assert.equal(res.code, 0);
    assert.equal(calls[0].root, path.join(tmp, 'mod dir'));
    assert.deepEqual(calls[0].options, { target: '26.4' });
  } finally {
    rmDir(tmp);
  }
});

test('scan exits 1 when errors exist and prints pure JSON with --json', async () => {
  const tmp = makeTempDir();
  try {
    const calls = [];
    const deps = {
      scanProject(root, options) {
        calls.push({ root, options });
        return LEGACY_SCAN;
      },
    };
    const res = await runCli(['scan', tmp, '--json'], { deps });
    assert.equal(res.code, 1);
    assert.equal(res.stderr, '');
    assert.deepEqual(parseJsonOnly(res.stdout), LEGACY_SCAN);
    assert.equal(calls.length, 1);
  } finally {
    rmDir(tmp);
  }
});

test('scan human output is readable, groups issues and omits ANSI when not a TTY', async () => {
  const tmp = makeTempDir();
  try {
    const deps = { scanProject: () => LEGACY_SCAN };
    const res = await runCli(['scan', tmp], { deps, isTTY: false });
    assert.equal(res.code, 1);
    assert.equal(res.stderr, '');
    assert.doesNotMatch(res.stdout, /\u001b\[/);
    assert.match(res.stdout, /portloop scan/);
    assert.match(res.stdout, /Minecraft\s+1\.21\.11 -> 26\.4/);
    assert.match(res.stdout, /Mappings\s+yarn/);
    assert.match(res.stdout, /Mod\s+legacy-mod @ 1\.0\.0/);
    assert.match(res.stdout, /1 error, 1 warning, 1 info/);
    assert.match(res.stdout, /ERROR\s+PL001\s+build\.gradle:2\s+Legacy Loom plugin id/);
    assert.match(res.stdout, /fix: Use id 'net\.fabricmc\.fabric-loom'/);
    assert.match(res.stdout, /WARN\s+PL004\s+gradle\.properties:5\s+Yarn mappings still configured/);
    assert.match(res.stdout, /INFO\s+PL009\s+Java 21 detected/);
    assert.match(res.stdout, /NOT READY/);
  } finally {
    rmDir(tmp);
  }
});

test('scan human output shows READY for a clean project', async () => {
  const tmp = makeTempDir();
  try {
    const res = await runCli(['scan', tmp], { deps: { scanProject: () => CLEAN_SCAN } });
    assert.equal(res.code, 0);
    assert.match(res.stdout, /0 errors, 0 warnings, 0 info/);
    assert.match(res.stdout, /No issues found\./);
    assert.match(res.stdout, /READY/);
    assert.doesNotMatch(res.stdout, /NOT READY/);
  } finally {
    rmDir(tmp);
  }
});

test('scan uses ANSI colors only on a TTY and respects NO_COLOR', async () => {
  const tmp = makeTempDir();
  try {
    const deps = { scanProject: () => LEGACY_SCAN };
    const colored = await runCli(['scan', tmp], { deps, isTTY: true });
    assert.equal(colored.code, 1);
    assert.match(colored.stdout, /\u001b\[/);

    const noColor = await runCli(['scan', tmp], { deps, isTTY: true, env: { NO_COLOR: '1' } });
    assert.equal(noColor.code, 1);
    assert.doesNotMatch(noColor.stdout, /\u001b\[/);
  } finally {
    rmDir(tmp);
  }
});

test('scan without ok/counts in result falls back to counting issues', async () => {
  const tmp = makeTempDir();
  try {
    const minimal = {
      root: tmp,
      target: '26.4',
      project: {},
      issues: [{ id: 'PL001', severity: 'error', message: 'Broken build' }],
    };
    const res = await runCli(['scan', tmp], { deps: { scanProject: () => minimal } });
    assert.equal(res.code, 1);
    assert.match(res.stdout, /1 error, 0 warnings, 0 info/);
    assert.match(res.stdout, /NOT READY/);
  } finally {
    rmDir(tmp);
  }
});

test('scan propagates core failures as exit 1 with a stderr message', async () => {
  const tmp = makeTempDir();
  try {
    const deps = {
      scanProject() {
        throw new Error('scanProject not implemented');
      },
    };
    const res = await runCli(['scan', tmp], { deps });
    assert.equal(res.code, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Error: scanProject not implemented/);

    const jsonRes = await runCli(['scan', tmp, '--json'], { deps });
    assert.equal(jsonRes.code, 1);
    const json = parseJsonOnly(jsonRes.stdout);
    assert.equal(json.ok, false);
    assert.match(json.error, /scanProject not implemented/);
  } finally {
    rmDir(tmp);
  }
});

/* ------------------------------------------------------------------ */
/* migrate                                                             */
/* ------------------------------------------------------------------ */

test('migrate passes target and dryRun, prints changes + manual checklist', async () => {
  const tmp = makeTempDir();
  try {
    const calls = [];
    const deps = {
      async migrateProject(root, options) {
        calls.push({ root, options });
        return MIGRATION;
      },
    };
    const res = await runCli(['migrate', tmp, '--dry-run'], { deps });
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].options, { target: '26.4', dryRun: true });
    assert.match(res.stdout, /portloop migrate/);
    assert.match(res.stdout, /dry run/);
    assert.match(res.stdout, /build\.gradle:2/);
    assert.match(res.stdout, /applied/);
    assert.match(res.stdout, /gradle\.properties:5/);
    assert.match(res.stdout, /Manual follow-up \(1\)/);
    assert.match(res.stdout, /LegacyMod\.java:12\s+MinecraftClient is Yarn-era; map manually/);
    assert.match(res.stdout, /Would change 1 file/);
    assert.match(res.stdout, /Dry run/);
  } finally {
    rmDir(tmp);
  }
});

test('migrate default run passes dryRun false and JSON is pure', async () => {
  const tmp = makeTempDir();
  try {
    const calls = [];
    const deps = {
      migrateProject(root, options) {
        calls.push({ root, options });
        return { ...MIGRATION, changes: [], filesChanged: [], manual: [] };
      },
    };
    const res = await runCli(['migrate', tmp, '--target', '26.3', '--json'], { deps });
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.deepEqual(calls[0].options, { target: '26.3', dryRun: false });
    const json = parseJsonOnly(res.stdout);
    assert.equal(json.ok, true);
    assert.deepEqual(json.changes, []);

    const human = await runCli(['migrate', tmp], { deps });
    assert.match(human.stdout, /No changes needed/);
    assert.match(human.stdout, /Done/);
  } finally {
    rmDir(tmp);
  }
});

test('migrate exits 1 and reports failure when ok is false', async () => {
  const tmp = makeTempDir();
  try {
    const deps = {
      migrateProject: () => ({ ok: false, root: tmp, target: '26.4', error: 'disk full', changes: [], manual: [] }),
    };
    const res = await runCli(['migrate', tmp], { deps });
    assert.equal(res.code, 1);
    assert.match(res.stdout, /FAILED/);
    assert.match(res.stdout, /disk full/);

    const jsonRes = await runCli(['migrate', tmp, '--json'], { deps });
    assert.equal(jsonRes.code, 1);
    assert.equal(parseJsonOnly(jsonRes.stdout).ok, false);
  } finally {
    rmDir(tmp);
  }
});

/* ------------------------------------------------------------------ */
/* verify                                                              */
/* ------------------------------------------------------------------ */

test('verify maps flags to verifyProject options and exits 0 on success', async () => {
  const tmp = makeTempDir();
  try {
    const calls = [];
    const deps = {
      async verifyProject(root, options) {
        calls.push({ root, options });
        return VERIFY_OK;
      },
    };
    const res = await runCli(
      ['verify', tmp, '--target', '26.2', '--timeout', '5', '--skip-build', '--run-gametest'],
      { deps },
    );
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].root, path.resolve(tmp));
    assert.deepEqual(calls[0].options, {
      target: '26.2',
      timeoutMs: 5000,
      skipBuild: true,
      runGametest: true,
    });
    assert.match(res.stdout, /portloop verify/);
    assert.match(res.stdout, /\[PASS\]\s+detect/);
    assert.match(res.stdout, /\[PASS\]\s+build/);
    assert.match(res.stdout, /1500ms/);
    assert.match(res.stdout, /VERIFY PASSED/);
  } finally {
    rmDir(tmp);
  }
});

test('verify defaults: target 26.4, 600s timeout, build enabled, no gametest', async () => {
  const tmp = makeTempDir();
  try {
    const calls = [];
    const deps = {
      verifyProject(root, options) {
        calls.push({ root, options });
        return VERIFY_OK;
      },
    };
    const res = await runCli(['verify', tmp, '--json'], { deps });
    assert.equal(res.code, 0);
    assert.deepEqual(calls[0].options, {
      target: '26.4',
      timeoutMs: 600000,
      skipBuild: false,
      runGametest: false,
    });
    assert.deepEqual(parseJsonOnly(res.stdout), VERIFY_OK);
  } finally {
    rmDir(tmp);
  }
});

test('verify failure exits 1, prints steps, output tail and triage', async () => {
  const tmp = makeTempDir();
  try {
    const deps = { verifyProject: () => VERIFY_FAIL };
    const res = await runCli(['verify', tmp], { deps });
    assert.equal(res.code, 1);
    assert.equal(res.stderr, '');
    assert.match(res.stdout, /\[FAIL\]\s+build/);
    assert.match(res.stdout, /cannot find symbol/);
    assert.match(res.stdout, /exit 1/);
    assert.match(res.stdout, /VERIFY FAILED/);
    assert.match(res.stdout, /Triage\s+compile/);
    assert.match(res.stdout, /Java compilation failed \(2 errors\)/);
    assert.match(res.stdout, /A Fabric API rename may still be needed/);
    assert.match(res.stdout, /src\/main\/java\/com\/example\/Foo\.java:12\s+cannot find symbol/);

    const jsonRes = await runCli(['verify', tmp, '--json'], { deps });
    assert.equal(jsonRes.code, 1);
    assert.deepEqual(parseJsonOnly(jsonRes.stdout), VERIFY_FAIL);
  } finally {
    rmDir(tmp);
  }
});

/* ------------------------------------------------------------------ */
/* report                                                              */
/* ------------------------------------------------------------------ */

test('report renders markdown to stdout and computes migration via dry run', async () => {
  const tmp = makeTempDir();
  try {
    const calls = { scan: [], migrate: [], render: [] };
    const deps = {
      scanProject(root, options) {
        calls.scan.push({ root, options });
        return LEGACY_SCAN;
      },
      migrateProject(root, options) {
        calls.migrate.push({ root, options });
        return MIGRATION;
      },
      renderReport(scan, migration) {
        calls.render.push({ scan, migration });
        return '# PortLoop Report\n\nbody';
      },
    };
    const res = await runCli(['report', tmp, '--target', '26.3'], { deps });
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    assert.equal(res.stdout, '# PortLoop Report\n\nbody\n');
    assert.equal(calls.scan.length, 1);
    assert.deepEqual(calls.scan[0].options, { target: '26.3' });
    assert.equal(calls.migrate.length, 1);
    assert.deepEqual(calls.migrate[0].options, { target: '26.3', dryRun: true, write: false });
    assert.equal(calls.render[0].scan, LEGACY_SCAN);
    assert.equal(calls.render[0].migration, MIGRATION);
  } finally {
    rmDir(tmp);
  }
});

test('report --out writes markdown to a path with spaces and prints the written path', async () => {
  const tmp = makeTempDir('portloop report ');
  try {
    const deps = {
      scanProject: () => LEGACY_SCAN,
      migrateProject: () => MIGRATION,
      renderReport: () => '# Report with spaces\n\nline',
    };
    const outArg = path.join(tmp, 'out dir', 'my report.md');
    const res = await runCli(['report', tmp, '--out', outArg], { cwd: ROOT, deps });
    assert.equal(res.code, 0);
    assert.equal(res.stderr, '');
    const absOut = path.resolve(ROOT, outArg);
    assert.equal(fs.readFileSync(absOut, 'utf8'), '# Report with spaces\n\nline\n');
    assert.match(res.stdout, /Report written to /);
    assert.ok(res.stdout.includes(absOut), 'stdout should include the written path');
  } finally {
    rmDir(tmp);
  }
});

test('report --json emits pure JSON, writes --out, and tolerates a failing migration dry run', async () => {
  const tmp = makeTempDir();
  try {
    const warnings = { count: 0 };
    const deps = {
      scanProject: () => LEGACY_SCAN,
      migrateProject() {
        throw new Error('migrate not implemented');
      },
      renderReport(scan, migration) {
        assert.equal(scan, LEGACY_SCAN);
        assert.equal(migration, null);
        return '# Report without migration\n';
      },
    };
    const outArg = path.join(tmp, 'report.md');
    const res = await runCli(['report', tmp, '--out', outArg, '--json'], { deps });
    assert.equal(res.code, 0);
    const json = parseJsonOnly(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.target, '26.4');
    assert.equal(json.out, path.resolve(outArg));
    assert.equal(json.markdown, '# Report without migration\n');
    assert.deepEqual(json.scan, LEGACY_SCAN);
    assert.equal(json.migration, null);
    assert.equal(fs.readFileSync(outArg, 'utf8'), '# Report without migration\n');
    assert.match(res.stderr, /Warning: could not compute planned migration: migrate not implemented/);
    warnings.count += 1;
    assert.equal(warnings.count, 1);
  } finally {
    rmDir(tmp);
  }
});

test('report --json without --out leaves out null', async () => {
  const tmp = makeTempDir();
  try {
    const deps = {
      scanProject: () => CLEAN_SCAN,
      migrateProject: () => null,
      renderReport: () => '# Clean',
    };
    const res = await runCli(['report', tmp, '--json'], { deps });
    assert.equal(res.code, 0);
    const json = parseJsonOnly(res.stdout);
    assert.equal(json.out, null);
    assert.equal(json.markdown, '# Clean');
  } finally {
    rmDir(tmp);
  }
});

/* ------------------------------------------------------------------ */
/* mcp command + argument edge cases                                   */
/* ------------------------------------------------------------------ */

test('mcp command invokes startMcpServer from deps', async () => {
  let called = 0;
  const deps = {
    async startMcpServer() {
      called += 1;
    },
  };
  const res = await runCli(['mcp'], { deps });
  assert.equal(res.code, 0);
  assert.equal(res.stderr, '');
  assert.equal(res.stdout, '');
  assert.equal(called, 1);
});

test('arg parsing supports --key=value, --, and patch targets', async () => {
  const tmp = makeTempDir();
  try {
    const dashDir = path.join(tmp, '-dash-dir');
    fs.mkdirSync(dashDir);
    const calls = [];
    const deps = {
      scanProject(root, options) {
        calls.push({ root, options });
        return { ...CLEAN_SCAN, root };
      },
    };
    const eqForm = await runCli(['scan', dashDir, '--target=26.4.1', '--json'], { deps });
    assert.equal(eqForm.code, 0);
    assert.equal(calls[0].root, path.resolve(dashDir));
    assert.deepEqual(calls[0].options, { target: '26.4' });

    const dashForm = await runCli(['scan', '--json', '--', '-dash-dir'], { cwd: tmp, deps });
    assert.equal(dashForm.code, 0, dashForm.stderr);
    assert.equal(calls[1].root, dashDir);
  } finally {
    rmDir(tmp);
  }
});

test('main does not throw on unexpected errors and returns 1', async () => {
  const tmp = makeTempDir();
  try {
    const deps = {
      renderReport: () => {
        throw new Error('render failed');
      },
      scanProject: () => CLEAN_SCAN,
      migrateProject: () => null,
    };
    const res = await runCli(['report', tmp], { deps });
    assert.equal(res.code, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /Error: render failed/);
  } finally {
    rmDir(tmp);
  }
});

/* ------------------------------------------------------------------ */
/* bin/portloop.js subprocess smoke tests                              */
/* ------------------------------------------------------------------ */

test('bin/portloop.js supports --help and --version', async () => {
  const help = await runBin(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /portloop scan <dir>/);
  assert.equal(help.stderr, '');

  const version = await runBin(['--version']);
  assert.equal(version.code, 0);
  assert.equal(version.stdout.trim(), PKG.version);
  assert.equal(version.stderr, '');
});

test('bin/portloop.js returns exit code 2 for usage errors', async () => {
  const noArgs = await runBin([]);
  assert.equal(noArgs.code, 2);
  assert.equal(noArgs.stdout, '');
  assert.match(noArgs.stderr, /Missing command/);

  const unknown = await runBin(['nope']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /Unknown command: 'nope'/);

  const jsonUsage = await runBin(['scan', '--json']);
  assert.equal(jsonUsage.code, 2);
  const json = parseJsonOnly(jsonUsage.stdout);
  assert.equal(json.ok, false);
  assert.match(json.error, /Missing required argument/);
  assert.match(jsonUsage.stderr, /Error: Missing required argument/);
});
