import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  verifyProject,
  findGradle,
  gradlePathCandidates,
  buildOutputTail,
  isBatchFile,
  BUILD_ARGS,
  GAMETEST_ARGS,
  MAX_OUTPUT_TAIL_LINES,
  MAX_OUTPUT_TAIL_CHARS,
} from '../src/core/verify.js';

// ---------------------------------------------------------------------------
// Offline test helpers: no real Gradle is ever started.
// ---------------------------------------------------------------------------

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portloop-verify-'));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp dirs.
    }
  }
});

function defaultWrapperName() {
  return process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
}

function writeWrapper(dir, name = defaultWrapperName(), content = '@echo off\r\n') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  if (!/\.(bat|cmd)$/i.test(name)) fs.chmodSync(file, 0o755);
  return file;
}

/**
 * Create a fake `spawn` implementation and a record of its calls.
 * `behavior(callIndex, command, args, options)` returns:
 *   { code, signal?, stdout?, stderr?, delayMs?, emitError?, syncThrow?, hang? }
 * `hang: true` never emits exit/close (timeout tests).
 */
function makeFakeSpawn(behavior) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const call = { command, args, options, index: calls.length };
    calls.push(call);

    if (typeof behavior === 'function') {
      const plan = behavior(call.index, command, args, options);
      if (plan && plan.syncThrow) throw plan.syncThrow;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killedWith = [];
      child.kill = (signal) => {
        child.killedWith.push(signal);
        return true;
      };
      const emitExit = () => {
        if (plan && plan.stdout != null) child.stdout.write(plan.stdout);
        if (plan && plan.stderr != null) child.stderr.write(plan.stderr);
        child.stdout.end();
        child.stderr.end();
        const code = plan && plan.code !== undefined ? plan.code : 0;
        const signal = plan && plan.signal !== undefined ? plan.signal : null;
        child.emit('exit', code, signal);
        child.emit('close', code, signal);
      };
      if (plan && plan.emitError) {
        process.nextTick(() => child.emit('error', plan.emitError));
      } else if (plan && plan.hang) {
        // intentionally never emits exit/close
      } else if (plan && plan.delayMs) {
        setTimeout(emitExit, plan.delayMs);
      } else {
        process.nextTick(emitExit);
      }
      return child;
    }

    // Default: instant success with no output.
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    process.nextTick(() => {
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
    });
    return child;
  };
  return { spawnImpl, calls };
}

/** Temp project with a wrapper, so detection succeeds without PATH lookups. */
function projectWithWrapper(wrapperName = defaultWrapperName()) {
  const dir = makeTempDir();
  const wrapper = writeWrapper(dir, wrapperName);
  return { dir, wrapper };
}

function stepNames(result) {
  return result.steps.map((step) => step.name);
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

test('findGradle: prefers gradlew.bat on win32 and gradlew on POSIX, in the project root', () => {
  const dir = makeTempDir();
  assert.equal(findGradle({ root: dir, env: {}, platform: 'win32' }), null);
  assert.equal(findGradle({ root: dir, env: {}, platform: 'linux' }), null);

  const bat = writeWrapper(dir, 'gradlew.bat');
  assert.deepEqual(findGradle({ root: dir, env: {}, platform: 'win32' }), { command: bat, source: 'wrapper:gradlew.bat' });

  const sh = writeWrapper(dir, 'gradlew');
  assert.equal(findGradle({ root: dir, env: {}, platform: 'win32' }).command, bat, 'gradlew.bat wins over gradlew on win32');
  assert.equal(findGradle({ root: dir, env: {}, platform: 'linux' }).command, sh, 'gradlew wins on POSIX');

  fs.rmSync(bat);
  assert.deepEqual(findGradle({ root: dir, env: {}, platform: 'win32' }), { command: sh, source: 'wrapper:gradlew' });
});

test('findGradle: falls back to gradle on PATH (Windows PATHEXT / POSIX)', () => {
  const bin = makeTempDir();
  const winGradle = path.join(bin, 'gradle.bat');
  fs.writeFileSync(winGradle, '@echo off\r\n');
  const env = { Path: bin }; // uppercase-agnostic lookup

  assert.deepEqual(findGradle({ root: null, env, platform: 'win32' }), { command: winGradle, source: 'path' });

  const posixBin = makeTempDir();
  const posixGradle = path.join(posixBin, 'gradle');
  fs.writeFileSync(posixGradle, '#!/bin/sh\n');
  fs.chmodSync(posixGradle, 0o755);
  // On Windows the temp dir is "C:\...", whose drive colon would be split as a
  // POSIX PATH separator; strip it so this behaves like a POSIX PATH entry.
  const posixPath = posixBin.replace(/^[A-Za-z]:/, '');
  const foundPosix = findGradle({ root: null, env: { PATH: posixPath }, platform: 'linux' });
  assert.equal(foundPosix.source, 'path');
  assert.equal(path.resolve(foundPosix.command), path.resolve(posixGradle));

  // Non-executable file on POSIX is not a launcher. (On Windows the X_OK check
  // in fs.accessSync is effectively a no-op, so only assert this on POSIX.)
  if (process.platform !== 'win32') {
    const notExec = path.join(makeTempDir(), 'gradle');
    fs.writeFileSync(notExec, 'nope');
    fs.chmodSync(notExec, 0o644);
    assert.equal(findGradle({ root: null, env: { PATH: path.dirname(notExec) }, platform: 'linux' }), null);
  }
});

test('gradlePathCandidates: resolves each PATH directory with PATHEXT on Windows', () => {
  const a = makeTempDir();
  const b = makeTempDir();
  const env = { PATH: `${a};"${b}";`, PATHEXT: '.EXE;.BAT' };
  const candidates = gradlePathCandidates({ env, platform: 'win32' });
  assert.equal(candidates[0], path.join(a, 'gradle.exe'));
  assert.equal(candidates[1], path.join(a, 'gradle.bat'));
  assert.ok(candidates.includes(path.join(b, 'gradle.exe')));
  assert.ok(candidates.includes(path.join(b, 'gradle.cmd')), 'missing PATHEXT entries are always tried');
  assert.equal(new Set(candidates.map((c) => c.toLowerCase())).size, candidates.length, 'no duplicates');

  assert.deepEqual(
    gradlePathCandidates({ env: { PATH: `/x:/y` }, platform: 'linux' }),
    [path.join('/x', 'gradle'), path.join('/y', 'gradle')],
  );
  assert.deepEqual(gradlePathCandidates({ env: {}, platform: 'linux' }), []);
});

test('no gradle: ok:false, detect step fails, triage.category=no-gradle', async () => {
  const dir = makeTempDir();
  const { spawnImpl, calls } = makeFakeSpawn(() => {
    throw new Error('spawn must not be called when no gradle exists');
  });
  const result = await verifyProject(dir, { env: {}, spawnImpl });

  assert.equal(result.ok, false);
  assert.equal(result.root, path.resolve(dir));
  assert.equal(result.target, '26.4');
  assert.equal(calls.length, 0, 'no child process is spawned');
  assert.deepEqual(stepNames(result), ['detect']);
  assert.equal(result.steps[0].ok, false);
  assert.match(result.steps[0].outputTail, /No Gradle executable found/);
  assert.equal(result.triage.category, 'no-gradle');
  assert.match(result.triage.summary, /No Gradle executable found/);
  assert.ok(result.triage.hints.length > 0);
  assert.match(result.triage.hints[0], /gradle wrapper --gradle-version 9\.8\.0/);
  assert.deepEqual(result.triage.locations, []);
});

test('gradleCommand override: missing path fails detect, existing path bypasses discovery', async () => {
  const dir = makeTempDir();
  const missing = await verifyProject(dir, { env: {}, gradleCommand: path.join(dir, 'does-not-exist', 'gradle') });
  assert.equal(missing.ok, false);
  assert.equal(missing.triage.category, 'no-gradle');
  assert.match(missing.steps[0].outputTail, /Configured Gradle command not found/);

  const fakeGradle = path.join(dir, 'custom-gradle');
  fs.writeFileSync(fakeGradle, '');
  const { spawnImpl, calls } = makeFakeSpawn(() => ({ code: 0 }));
  const ok = await verifyProject(dir, { env: {}, gradleCommand: fakeGradle, spawnImpl });
  assert.equal(ok.ok, true);
  assert.equal(ok.steps[0].ok, true);
  assert.equal(ok.steps[0].command, fakeGradle);
  assert.equal(calls[0].command, fakeGradle);
});

test('gradleCommand override: bare command name is used verbatim', async () => {
  const dir = makeTempDir();
  const { spawnImpl, calls } = makeFakeSpawn(() => ({ code: 0 }));
  const result = await verifyProject(dir, { env: {}, gradleCommand: 'my-gradle', spawnImpl });
  assert.equal(result.ok, true);
  assert.equal(calls[0].command, 'my-gradle');
});

// ---------------------------------------------------------------------------
// skipBuild
// ---------------------------------------------------------------------------

test('skipBuild: only detect runs, ok:true when gradle is found, no spawn', async () => {
  const { dir, wrapper } = projectWithWrapper();
  const { spawnImpl, calls } = makeFakeSpawn(() => {
    throw new Error('build must not be spawned with skipBuild');
  });
  const result = await verifyProject(dir, { skipBuild: true, spawnImpl, env: {} });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 0);
  assert.deepEqual(stepNames(result), ['detect']);
  assert.equal(result.steps[0].ok, true);
  assert.equal(result.steps[0].command, wrapper);
  assert.equal(result.triage, null);
});

// ---------------------------------------------------------------------------
// Build: success and command shape
// ---------------------------------------------------------------------------

test('success: runs build --no-daemon --console=plain, captures output, triage:null', async () => {
  const { dir, wrapper } = projectWithWrapper();
  const stdout = '> Task :compileJava\n> Task :build\nBUILD SUCCESSFUL in 42s\n';
  const { spawnImpl, calls } = makeFakeSpawn(() => ({ code: 0, stdout, stderr: 'warning: something\n' }));

  const result = await verifyProject(dir, { spawnImpl, env: {}, timeoutMs: 5000 });

  assert.equal(result.ok, true);
  assert.equal(result.target, '26.4');
  assert.equal(result.root, path.resolve(dir));
  assert.deepEqual(stepNames(result), ['detect', 'build']);
  assert.equal(result.triage, null);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, wrapper);
  assert.deepEqual(calls[0].args, ['build', '--no-daemon', '--console=plain']);
  assert.deepEqual([...BUILD_ARGS], ['build', '--no-daemon', '--console=plain']);
  assert.equal(calls[0].options.cwd, path.resolve(dir));
  assert.equal(calls[0].options.shell, false);

  const build = result.steps[1];
  assert.equal(build.name, 'build');
  assert.equal(build.ok, true);
  assert.equal(build.exitCode, 0);
  assert.equal(typeof build.durationMs, 'number');
  assert.ok(build.durationMs >= 0);
  assert.ok(build.command.startsWith(wrapper));
  assert.ok(build.command.endsWith('build --no-daemon --console=plain'));
  assert.match(build.outputTail, /BUILD SUCCESSFUL in 42s/);
  assert.match(build.outputTail, /warning: something/);
  assert.ok(!build.outputTail.includes('\u001b['));
});

test('gametest: runs after a successful build, uses runGameTest --no-daemon --console=plain', async () => {
  const { dir, wrapper } = projectWithWrapper();
  const { spawnImpl, calls } = makeFakeSpawn((index) => {
    if (index === 0) return { code: 0, stdout: 'BUILD SUCCESSFUL\n' };
    return { code: 0, stdout: 'GameTest passed: 12/12\n' };
  });

  const result = await verifyProject(dir, { spawnImpl, env: {}, runGametest: true });

  assert.equal(result.ok, true);
  assert.deepEqual(stepNames(result), ['detect', 'build', 'gametest']);
  assert.equal(result.triage, null);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].command, wrapper);
  assert.deepEqual(calls[1].args, ['runGameTest', '--no-daemon', '--console=plain']);
  assert.deepEqual([...GAMETEST_ARGS], ['runGameTest', '--no-daemon', '--console=plain']);
  assert.equal(result.steps[2].ok, true);
  assert.match(result.steps[2].outputTail, /GameTest passed/);
});

test('gametest: a build failure stops the pipeline before runGameTest', async () => {
  const { dir } = projectWithWrapper();
  const { spawnImpl, calls } = makeFakeSpawn(() => ({
    code: 1,
    stderr: 'error: cannot find symbol',
  }));

  const result = await verifyProject(dir, { spawnImpl, env: {}, runGametest: true });

  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
  assert.deepEqual(stepNames(result), ['detect', 'build']);
  assert.equal(result.triage.category, 'compile');
});

// ---------------------------------------------------------------------------
// Failure triage through verifyProject
// ---------------------------------------------------------------------------

test('compile error: exitCode 1 + javac output -> triage compile with locations', async () => {
  const { dir } = projectWithWrapper();
  const stderr = [
    'C:\\proj\\src\\main\\java\\com\\example\\Foo.java:12: error: cannot find symbol',
    '  symbol: class MinecraftClient',
    'src/main/java/com/example/Bar.java:[34,5] error: package net.minecraft.client does not exist',
    '> Task :compileJava FAILED',
    'BUILD FAILED in 3s',
  ].join('\n');
  const { spawnImpl } = makeFakeSpawn(() => ({ code: 1, stdout: '> Task :compileJava\n', stderr }));

  const result = await verifyProject(dir, { spawnImpl, env: {} });

  assert.equal(result.ok, false);
  assert.equal(result.steps[1].ok, false);
  assert.equal(result.steps[1].exitCode, 1);
  assert.deepEqual(stepNames(result), ['detect', 'build']);
  assert.equal(result.triage.category, 'compile');
  assert.equal(result.triage.locations.length, 2);
  assert.deepEqual(result.triage.locations[0], {
    file: 'C:\\proj\\src\\main\\java\\com\\example\\Foo.java',
    line: 12,
    message: 'error: cannot find symbol',
  });
  assert.equal(result.triage.locations[1].line, 34);
  assert.match(result.steps[1].outputTail, /cannot find symbol/);
});

test('dependency error: Could not resolve -> triage dependency', async () => {
  const { dir } = projectWithWrapper();
  const stderr = [
    'FAILURE: Build failed with an exception.',
    '* What went wrong:',
    'Could not resolve all files for configuration \':compileClasspath\'.',
    '> Could not find net.fabricmc.fabric-api:fabric-api:0.170.1+26.4.1.',
    '> No matching variant of net.fabricmc.fabric-loom:1.19.7 was found.',
  ].join('\n');
  const { spawnImpl } = makeFakeSpawn(() => ({ code: 1, stdout: '', stderr }));

  const result = await verifyProject(dir, { spawnImpl, env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.triage.category, 'dependency');
  assert.match(result.triage.summary, /Could not resolve/);
});

test('mixin error: Mixin apply failed in stdout -> triage mixin', async () => {
  const { dir } = projectWithWrapper();
  const stdout = [
    '> Task :compileJava',
    'java.lang.RuntimeException: Mixin apply failed legacy-mod.mixins.json:ExampleMixin -> net.minecraft.class_123',
    'Caused by: org.spongepowered.asm.mixin.injection.throwables.InvalidInjectionException: Critical injection failure',
    '> Task :compileJava FAILED',
  ].join('\n');
  const { spawnImpl } = makeFakeSpawn(() => ({ code: 1, stdout }));

  const result = await verifyProject(dir, { spawnImpl, env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.triage.category, 'mixin');
});

test('java version error: Unsupported class file major version -> triage java-version', async () => {
  const { dir } = projectWithWrapper();
  const { spawnImpl } = makeFakeSpawn(() => ({
    code: 1,
    stderr: 'Could not execute Gradle build: Unsupported class file major version 69',
  }));

  const result = await verifyProject(dir, { spawnImpl, env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.triage.category, 'java-version');
});

test('network error: UnknownHostException -> triage network', async () => {
  const { dir } = projectWithWrapper();
  const { spawnImpl } = makeFakeSpawn(() => ({
    code: 1,
    stdout: 'java.net.UnknownHostException: maven.fabricmc.net\nConnection timed out: connect\n',
  }));

  const result = await verifyProject(dir, { spawnImpl, env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.triage.category, 'network');
});

test('gradle wrapper download failure: verify fails and triages as network', async () => {
  const { dir } = projectWithWrapper();
  const stderr = [
    'Downloading https://services.gradle.org/distributions/gradle-9.8.0-bin.zip',
    'Exception in thread "main" java.io.IOException: Server returned HTTP response code: 502 for URL: https://services.gradle.org/distributions/gradle-9.8.0-bin.zip',
    '        at org.gradle.wrapper.Download.downloadInternal(Download.java:66)',
  ].join('\n');
  const { spawnImpl } = makeFakeSpawn(() => ({ code: 1, stdout: '', stderr }));

  const result = await verifyProject(dir, { spawnImpl, env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.triage.category, 'network');
  assert.match(result.triage.summary, /HTTP response code: 502/);
  assert.ok(result.triage.hints.some((hint) => /wrapper|distribution/i.test(hint)));
});

test('test failure: runGameTest FAILED -> triage test', async () => {
  const { dir } = projectWithWrapper();
  const { spawnImpl } = makeFakeSpawn((index) => {
    if (index === 0) return { code: 0, stdout: 'BUILD SUCCESSFUL\n' };
    return {
      code: 1,
      stdout: '> Task :runGameTest FAILED\nGameTest example:test_smoke failed\nThere were failing tests.\n',
    };
  });

  const result = await verifyProject(dir, { spawnImpl, env: {}, runGametest: true });
  assert.equal(result.ok, false);
  assert.deepEqual(stepNames(result), ['detect', 'build', 'gametest']);
  assert.equal(result.steps[2].ok, false);
  assert.equal(result.triage.category, 'test');
});

test('unknown failure: unrecognized output -> triage unknown', async () => {
  const { dir } = projectWithWrapper();
  const { spawnImpl } = makeFakeSpawn(() => ({
    code: 1,
    stderr: 'FAILURE: Build failed with an exception.\n* What went wrong:\nSomething very odd happened.\n',
  }));

  const result = await verifyProject(dir, { spawnImpl, env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.triage.category, 'unknown');
});

// ---------------------------------------------------------------------------
// Timeouts, spawn errors and Windows batch handling
// ---------------------------------------------------------------------------

test('timeout: kills the child (SIGTERM then SIGKILL), fails with timedOut and an unknown triage', async () => {
  const { dir } = projectWithWrapper();
  const children = [];
  const { spawnImpl, calls } = makeFakeSpawn(() => ({ hang: true }));
  const wrappedSpawn = (command, args, options) => {
    const child = spawnImpl(command, args, options);
    children.push(child);
    return child;
  };

  const started = Date.now();
  const result = await verifyProject(dir, { spawnImpl: wrappedSpawn, env: {}, timeoutMs: 40 });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
  assert.equal(children.length, 1);
  assert.deepEqual(children[0].killedWith, ['SIGTERM', 'SIGKILL']);
  const build = result.steps[1];
  assert.equal(build.ok, false);
  assert.equal(build.timedOut, true);
  assert.match(build.outputTail, /timed out after 40ms/);
  assert.equal(result.triage.category, 'unknown');
  // SIGTERM at 40ms, SIGKILL at ~1040ms, hard stop at ~2040ms; must settle well before 6s.
  assert.ok(elapsed < 5000, `verify settled in ${elapsed}ms`);
});

test('timeout: a hung child that exits 0 when SIGTERM arrives is still a timeout failure', async () => {
  const { dir } = projectWithWrapper();
  const { spawnImpl } = makeFakeSpawn(() => ({ hang: true }));
  const wrappedSpawn = (command, args, options) => {
    const child = spawnImpl(command, args, options);
    child.kill = (signal) => {
      child.killedWith = [...(child.killedWith ?? []), signal];
      if (signal === 'SIGTERM') {
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      }
      return true;
    };
    return child;
  };

  const result = await verifyProject(dir, { spawnImpl: wrappedSpawn, env: {}, timeoutMs: 30 });
  assert.equal(result.ok, false);
  assert.equal(result.steps[1].timedOut, true);
  assert.equal(result.triage.category, 'unknown');
});

test('timeout during network wait: partial output mentioning a connection timeout triages as network', async () => {
  const { dir } = projectWithWrapper();
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    child.stdout.write('Downloading https://maven.fabricmc.net/...\nConnection timed out: connect\n');
    child.stdout.end();
    child.stderr.end();
    // never exits; verifyProject must kill it and settle by hard stop
    return child;
  };

  const result = await verifyProject(dir, { spawnImpl, env: {}, timeoutMs: 30 });
  assert.equal(result.ok, false);
  assert.equal(result.steps[1].timedOut, true);
  assert.equal(result.triage.category, 'network');
  assert.match(result.triage.summary, /Connection timed out/);
  assert.match(result.steps[1].outputTail, /timed out after 30ms/);
});

test('spawn error event (ENOENT): reported in the step and triaged as unknown', async () => {
  const { dir } = projectWithWrapper();
  const enoent = Object.assign(new Error('spawn gradlew.bat ENOENT'), { code: 'ENOENT' });
  const { spawnImpl } = makeFakeSpawn(() => ({ emitError: enoent }));

  const result = await verifyProject(dir, { spawnImpl, env: {} });
  assert.equal(result.ok, false);
  assert.equal(result.steps[1].ok, false);
  assert.equal(result.steps[1].exitCode, null);
  assert.match(result.steps[1].outputTail, /spawn gradlew\.bat ENOENT/);
  assert.equal(result.triage.category, 'unknown');
});

test('spawnImpl throwing synchronously: verification fails gracefully instead of rejecting', async () => {
  const { dir } = projectWithWrapper();
  const { spawnImpl } = makeFakeSpawn(() => {
    throw Object.assign(new Error('boom'), { code: 'EACCES' });
  });
  const result = await verifyProject(dir, { spawnImpl, env: {} });
  assert.equal(result.ok, false);
  assert.match(result.steps[1].outputTail, /boom/);
  assert.equal(result.triage.category, 'unknown');
});

test('windows .bat: EINVAL triggers a cmd.exe /d /s /c retry with quoted args and succeeds', async () => {
  const dir = makeTempDir();
  const wrapper = writeWrapper(dir, 'gradlew.bat');
  const eInval = Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
  const { spawnImpl, calls } = makeFakeSpawn((index) => {
    if (index === 0) return { syncThrow: eInval };
    return { code: 0, stdout: 'BUILD SUCCESSFUL\n' };
  });

  const result = await verifyProject(dir, { spawnImpl, env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, platform: 'win32' });

  assert.equal(result.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].command, wrapper);
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(calls[1].args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(calls[1].command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(calls[1].options.windowsVerbatimArguments, true);
  assert.equal(calls[1].args[3], `""${wrapper}" "build" "--no-daemon" "--console=plain""`);
  // The reported command stays the user-facing gradlew invocation.
  assert.equal(result.steps[1].command, `${wrapper} build --no-daemon --console=plain`);
});

test('windows .bat: EINVAL on the retry is not retried forever', async () => {
  const dir = makeTempDir();
  writeWrapper(dir, 'gradlew.bat');
  const eInval = Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
  const { spawnImpl, calls } = makeFakeSpawn(() => ({ syncThrow: eInval }));

  const result = await verifyProject(dir, { spawnImpl, env: {}, platform: 'win32' });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 2);
  assert.equal(result.triage.category, 'unknown');
});

test('windows .bat: an ENOENT error does not trigger the cmd.exe retry', async () => {
  const { dir } = projectWithWrapper('gradlew.bat');
  const enoent = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
  const { spawnImpl, calls } = makeFakeSpawn(() => ({ emitError: enoent }));
  const result = await verifyProject(dir, { spawnImpl, env: {}, platform: 'win32' });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
});

test('posix gradlew: no cmd.exe retry even if spawn throws EINVAL', async () => {
  const dir = makeTempDir();
  writeWrapper(dir, 'gradlew');
  const eInval = Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' });
  const { spawnImpl, calls } = makeFakeSpawn(() => ({ syncThrow: eInval }));
  const result = await verifyProject(dir, { spawnImpl, env: {}, platform: 'linux', spawnPlatform: 'linux' });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, path.join(dir, 'gradlew'));
});

test('isBatchFile: only .bat/.cmd on win32', () => {
  assert.equal(isBatchFile('C:\\p\\gradlew.bat', 'win32'), true);
  assert.equal(isBatchFile('C:\\p\\gradlew.CMD', 'win32'), true);
  assert.equal(isBatchFile('C:\\p\\gradlew', 'win32'), false);
  assert.equal(isBatchFile('/p/gradlew.bat', 'linux'), false);
  assert.equal(isBatchFile(null, 'win32'), false);
});

// ---------------------------------------------------------------------------
// Output tail truncation
// ---------------------------------------------------------------------------

test('buildOutputTail: keeps the last 40 lines', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`);
  const tail = buildOutputTail(lines.join('\n'), '', null);
  const kept = tail.split('\n');
  assert.equal(kept.length, MAX_OUTPUT_TAIL_LINES);
  assert.equal(kept[0], 'line-61');
  assert.equal(kept.at(-1), 'line-100');
});

test('buildOutputTail: caps at 4000 characters and keeps the end of the output', () => {
  const big = `${'x'.repeat(10000)}TAIL-MARKER`;
  const tail = buildOutputTail(big, '', null);
  assert.equal(tail.length, MAX_OUTPUT_TAIL_CHARS);
  assert.ok(tail.endsWith('TAIL-MARKER'));
});

test('buildOutputTail: keeps the timeout note within the 4000-char budget', () => {
  const big = 'y'.repeat(10000);
  const note = '[portloop] Gradle timed out after 50ms and was terminated.';
  const tail = buildOutputTail(big, '', note);
  assert.ok(tail.length <= MAX_OUTPUT_TAIL_CHARS, `tail length ${tail.length}`);
  assert.ok(tail.endsWith(note));
});

test('buildOutputTail: handles CRLF, ANSI codes, empty and Buffer inputs', () => {
  assert.equal(buildOutputTail('', '', null), '');
  assert.equal(buildOutputTail(null, undefined, null), '');
  const tail = buildOutputTail(Buffer.from('\u001b[31mred\u001b[0m\r\nsecond\r\n'), Buffer.from('err-line\n'), null);
  assert.equal(tail, 'red\nsecond\nerr-line');
  assert.equal(buildOutputTail('', '', '[portloop] note'), '[portloop] note');
});

test('outputTail never exceeds 40 lines in a real verifyProject failure', async () => {
  const { dir } = projectWithWrapper();
  const many = Array.from({ length: 200 }, (_, i) => `gradle line ${i + 1}`).join('\n');
  const { spawnImpl } = makeFakeSpawn(() => ({ code: 1, stdout: `${many}\nerror: cannot find symbol\n` }));
  const result = await verifyProject(dir, { spawnImpl, env: {} });
  const tail = result.steps[1].outputTail;
  assert.ok(tail.split('\n').length <= MAX_OUTPUT_TAIL_LINES);
  assert.ok(tail.length <= MAX_OUTPUT_TAIL_CHARS);
  assert.match(tail, /error: cannot find symbol/);
});

// ---------------------------------------------------------------------------
// Contract shape
// ---------------------------------------------------------------------------

test('result shape matches the ARCH.md contract for every outcome', async () => {
  const { dir } = projectWithWrapper();
  const { spawnImpl } = makeFakeSpawn(() => ({ code: 0 }));
  const result = await verifyProject(dir, { spawnImpl, env: {} });

  assert.deepEqual(Object.keys(result).sort(), ['ok', 'root', 'steps', 'target', 'triage']);
  for (const step of result.steps) {
    assert.equal(typeof step.name, 'string');
    assert.equal(typeof step.ok, 'boolean');
    assert.ok('command' in step);
    assert.ok('exitCode' in step);
    assert.equal(typeof step.durationMs, 'number');
    assert.equal(typeof step.outputTail, 'string');
  }
  assert.deepEqual(stepNames(result), ['detect', 'build']);
});
