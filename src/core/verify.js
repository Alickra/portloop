/**
 * Headless verification runner for PortLoop (Agent C).
 *
 * `verifyProject(root, options)` runs the project's Gradle build (and
 * optionally its game tests) without a GUI, captures stdout/stderr, and hands
 * any failure to `triageOutput()` for classification.
 *
 * Pipeline:
 *   1. detect  — locate `<root>/gradlew.bat` / `<root>/gradlew`, else `gradle`
 *                (via PATH + PATHEXT on Windows). `gradleCommand` overrides.
 *   2. build   — `<gradle> build --no-daemon --console=plain`
 *   3. gametest (optional, `runGametest: true`) — `<gradle> runGameTest --no-daemon --console=plain`
 *
 * Returned shape:
 *   {
 *     ok: boolean,
 *     target: string,
 *     root: string (absolute),
 *     steps: [{ name, ok, command, exitCode, durationMs, outputTail, timedOut }],
 *     triage: TriageResult | null   // null on success, category 'no-gradle' when detect fails
 *   }
 *
 * `skipBuild: true` returns only the detect step (`ok: true` when Gradle was found).
 * `spawnImpl` is injectable so tests can drive fake child processes offline;
 * it defaults to `child_process.spawn`.
 *
 * Timeouts: when a step exceeds `timeoutMs` the child is sent SIGTERM, then
 * SIGKILL after a short grace period; `outputTail` ends with a timeout note and
 * the output is still triaged (a killed build usually lands in `unknown`, or
 * `network` when the captured lines contain a connection timeout).
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { triageOutput } from './triage.js';
import { recommendedGradle } from './versions.js';

export const DEFAULT_TIMEOUT_MS = 600000;
export const BUILD_ARGS = Object.freeze(['build', '--no-daemon', '--console=plain']);
export const GAMETEST_ARGS = Object.freeze(['runGameTest', '--no-daemon', '--console=plain']);
export const MAX_OUTPUT_TAIL_LINES = 40;
export const MAX_OUTPUT_TAIL_CHARS = 4000;

const WRAPPER_NAMES = ['gradlew.bat', 'gradlew'];
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
/** Hard cap for captured stdout/stderr per step (2 MiB each). */
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
/** After the child emits 'exit', wait at most this long for stdio/'close'. */
const EXIT_GRACE_MS = 1000;
/** Grace period between SIGTERM and SIGKILL when a step times out. */
const KILL_GRACE_MS = 1000;
/** After SIGKILL, stop waiting for an 'exit' event after this long. */
const KILL_GIVE_UP_MS = 2000;

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

// ---------------------------------------------------------------------------
// Gradle discovery
// ---------------------------------------------------------------------------

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath, platform) {
  if (!isFile(filePath)) return false;
  if (platform === 'win32') return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Case-insensitive environment lookup (Windows env keys are case-insensitive). */
function getEnv(env, name) {
  if (!env) return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) return env[key];
  }
  return undefined;
}

/**
 * Candidate paths for a `gradle` launcher found on PATH, in resolution order.
 * On Windows each PATH dir is combined with PATHEXT (default
 * `.COM;.EXE;.BAT;.CMD`); elsewhere the single `gradle` entry is used.
 *
 * @param {{ env?: Record<string, string|undefined>, platform?: string }} [opts]
 * @returns {string[]}
 */
export function gradlePathCandidates({ env = process.env, platform = process.platform } = {}) {
  const pathValue = getEnv(env, 'PATH');
  if (!pathValue) return [];

  const separator = platform === 'win32' ? ';' : ':';
  const dirs = String(pathValue)
    .split(separator)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  const out = [];
  const seen = new Set();
  const push = (candidate) => {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(candidate);
  };

  if (platform === 'win32') {
    const rawExts = getEnv(env, 'PATHEXT');
    const exts = String(rawExts || DEFAULT_PATHEXT)
      .split(';')
      .map((ext) => ext.trim().toLowerCase())
      .filter(Boolean);
    // Make sure batch/exe extensions are always tried even if PATHEXT is odd.
    for (const required of ['.com', '.exe', '.bat', '.cmd']) {
      if (!exts.includes(required)) exts.push(required);
    }
    for (const dir of dirs) {
      for (const ext of exts) push(path.join(dir, `gradle${ext}`));
    }
  } else {
    for (const dir of dirs) push(path.join(dir, 'gradle'));
  }
  return out;
}

/**
 * Find a Gradle launcher: project wrapper first (`gradlew.bat`, `gradlew`),
 * then `gradle` on PATH.
 *
 * @param {{ root?: string, env?: Record<string, string|undefined>, platform?: string }} [opts]
 * @returns {{ command: string, source: 'wrapper:gradlew.bat'|'wrapper:gradlew'|'path' } | null}
 */
export function findGradle({ root = null, env = process.env, platform = process.platform } = {}) {
  if (root) {
    // Windows prefers gradlew.bat; POSIX prefers the shell script gradlew.
    const names = platform === 'win32' ? WRAPPER_NAMES : ['gradlew', 'gradlew.bat'];
    for (const name of names) {
      const candidate = path.join(root, name);
      if (isExecutableFile(candidate, platform)) {
        return { command: candidate, source: `wrapper:${name}` };
      }
    }
  }
  for (const candidate of gradlePathCandidates({ env, platform })) {
    if (isExecutableFile(candidate, platform)) {
      return { command: candidate, source: 'path' };
    }
  }
  return null;
}

/**
 * Resolve the Gradle command for a verification run.
 * `gradleCommand` (when non-empty) overrides discovery: a bare name is used
 * verbatim, while something that looks like a path must exist on disk.
 */
function resolveGradle({ root, gradleCommand, env, platform }) {
  if (gradleCommand != null && String(gradleCommand).trim() !== '') {
    const value = String(gradleCommand).trim();
    const looksLikePath = path.isAbsolute(value) || /[\\/]/.test(value);
    if (looksLikePath && !isFile(value)) {
      return { found: false, command: null, source: null, reason: `Configured Gradle command not found: ${value}` };
    }
    return { found: true, command: value, source: 'option', reason: null };
  }
  const found = findGradle({ root, env, platform });
  if (found) {
    return { found: true, command: found.command, source: found.source, reason: null };
  }
  return {
    found: false,
    command: null,
    source: null,
    reason: `No Gradle executable found: no gradlew.bat or gradlew in ${root}, and no "gradle" on PATH.`,
  };
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

function formatError(err) {
  if (err == null) return 'Unknown error';
  if (typeof err === 'string') return err;
  return err.message != null ? String(err.message) : String(err);
}

function quoteForDisplay(value) {
  const text = String(value);
  return /[\s"']/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text;
}

/** Human-readable command line, e.g. `C:\proj\gradlew.bat build --no-daemon --console=plain`. */
export function buildCommandLine(command, args = [], _platform = process.platform) {
  return [command, ...args].map(quoteForDisplay).join(' ');
}

function stripAnsi(text) {
  return text.replace(ANSI_RE, '');
}

/**
 * Build the truncated tail of captured output: at most the last 40 lines, then
 * at most the last 4000 characters. stdout and stderr are concatenated (stdout
 * first). An optional `note` line (timeout / spawn error) is appended last.
 *
 * @param {string|Buffer|null|undefined} stdout
 * @param {string|Buffer|null|undefined} stderr
 * @param {string|null} [note]
 * @returns {string}
 */
export function buildOutputTail(stdout, stderr, note = null) {
  const normalize = (value) => {
    if (value == null) return '';
    const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
    return stripAnsi(text).replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  };
  const parts = [normalize(stdout), normalize(stderr)].filter((part) => part.trim().length > 0);
  const joined = parts.join('\n').trim();
  let lines = joined === '' ? [] : joined.split('\n');
  if (lines.length > MAX_OUTPUT_TAIL_LINES) lines = lines.slice(-MAX_OUTPUT_TAIL_LINES);
  let tail = lines.join('\n');
  const noteText = note ? String(note) : '';
  // Keep the note inside the character budget so the whole tail never exceeds
  // MAX_OUTPUT_TAIL_CHARS (unless the note alone is longer than the budget).
  const budget = noteText ? Math.max(0, MAX_OUTPUT_TAIL_CHARS - noteText.length - 1) : MAX_OUTPUT_TAIL_CHARS;
  if (tail.length > budget) tail = budget > 0 ? tail.slice(-budget) : '';
  if (noteText) tail = tail.length > 0 ? `${tail}\n${noteText}` : noteText;
  return tail;
}

// ---------------------------------------------------------------------------
// Child process execution
// ---------------------------------------------------------------------------

/** True for Windows batch launchers that Node cannot spawn directly with shell:false. */
export function isBatchFile(command, platform = process.platform) {
  return platform === 'win32' && /\.(bat|cmd)$/i.test(String(command ?? ''));
}

/**
 * Wrap a .bat/.cmd invocation in `cmd.exe /d /s /c "<inner>"`.
 * The whole inner command is double-quoted (cmd /s strips the outer pair), and
 * every argument is quoted individually so paths with spaces survive.
 */
function cmdInvocation(command, args, env = process.env) {
  const comspec = getEnv(env, 'ComSpec') || process.env.ComSpec || 'cmd.exe';
  const inner = [command, ...args].map((part) => `"${String(part).replace(/"/g, '""')}"`).join(' ');
  return { command: comspec, args: ['/d', '/s', '/c', `"${inner}"`] };
}

/**
 * Spawn one child process and capture its output/exit status as a promise.
 * Never rejects: spawn failures and timeouts are reported in the result.
 */
function spawnAndCapture({ spawnCommand, spawnArgs, spawnOptions, spawnImpl, timeoutMs }) {
  return new Promise((resolve) => {
    const capture = { out: [], err: [], bytes: 0 };
    let child = null;
    let settled = false;
    let exitInfo = null;
    let closeInfo = null;
    let errorMessage = null;
    let errorCode = null;
    let timedOut = false;
    let terminated = false;
    let timeoutTimer = null;
    let killTimer = null;
    let hardTimer = null;
    let closeTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      if (closeTimer) clearTimeout(closeTimer);
      const info = exitInfo ?? closeInfo;
      resolve({
        exitCode: info && typeof info.code === 'number' ? info.code : null,
        signal: (info && info.signal) || null,
        timedOut,
        terminated,
        error: errorMessage,
        errorCode,
        stdout: Buffer.concat(capture.out).toString('utf8'),
        stderr: Buffer.concat(capture.err).toString('utf8'),
      });
    };

    const append = (kind, chunk) => {
      if (chunk == null || capture.bytes >= MAX_CAPTURE_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length === 0) return;
      const remaining = MAX_CAPTURE_BYTES - capture.bytes;
      const piece = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      capture.bytes += piece.length;
      capture[kind].push(piece);
    };

    const killChild = (signal) => {
      try {
        if (child && typeof child.kill === 'function') child.kill(signal);
      } catch {
        // Child already gone; nothing else to do.
      }
    };

    try {
      child = spawnImpl(spawnCommand, spawnArgs, spawnOptions);
    } catch (err) {
      errorMessage = formatError(err);
      errorCode = err && err.code != null ? String(err.code) : null;
      exitInfo = { code: null, signal: null };
      finish();
      return;
    }

    if (!child || typeof child.on !== 'function') {
      errorMessage = 'spawnImpl did not return a child process';
      finish();
      return;
    }

    const attach = (stream, kind) => {
      if (!stream || typeof stream.on !== 'function') return;
      stream.on('data', (chunk) => append(kind, chunk));
      stream.on('error', () => {});
    };
    attach(child.stdout, 'out');
    attach(child.stderr, 'err');

    child.on('error', (err) => {
      if (settled) return;
      errorMessage = formatError(err);
      errorCode = err && err.code != null ? String(err.code) : null;
      exitInfo = exitInfo ?? { code: null, signal: null };
      finish();
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      exitInfo = { code: typeof code === 'number' ? code : null, signal: signal ?? null };
      if (terminated) {
        // The process died because WE sent SIGKILL after a timeout. Do not wait
        // for 'close': a surviving grandchild may keep the pipes open.
        finish();
        return;
      }
      // 'close' normally follows right after stdio flushes; bound the wait so
      // a pipe held open by a grandchild can never hang verification.
      closeTimer = setTimeout(finish, EXIT_GRACE_MS);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      closeInfo = {
        code: typeof code === 'number' ? code : (exitInfo ? exitInfo.code : null),
        signal: signal ?? (exitInfo ? exitInfo.signal : null),
      };
      finish();
    });

    // Bounded hard stop: even if a SIGKILLed child never emits 'exit' (fake
    // spawns in tests, or a wedged OS process), the promise always settles.
    const startHardStop = () => {
      if (hardTimer) return;
      hardTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        exitInfo = exitInfo ?? { code: null, signal: 'SIGKILL' };
        finish();
      }, KILL_GIVE_UP_MS);
    };

    timeoutTimer = setTimeout(() => {
      if (settled || exitInfo) return;
      timedOut = true;
      terminated = true;
      killChild('SIGTERM');
      killTimer = setTimeout(() => {
        if (settled) return;
        killChild('SIGKILL');
        startHardStop();
      }, KILL_GRACE_MS);
    }, Math.max(1, timeoutMs));
  });
}

/**
 * Run one Gradle step and normalize its outcome.
 * @returns {Promise<{ok:boolean, command:string, args:string[], commandLine:string, exitCode:number|null, signal:string|null, durationMs:number, timedOut:boolean, error:string|null, stdout:string, stderr:string, outputTail:string}>}
 */
async function runGradleCommand({ command, args, cwd, timeoutMs, spawnImpl, platform, env }) {
  const started = performance.now();
  const hardDeadline = Date.now() + timeoutMs;
  const elapsed = () => Math.max(0, Math.round(performance.now() - started));
  const baseOptions = { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };

  let attempt = await spawnAndCapture({
    spawnCommand: command,
    spawnArgs: args,
    spawnOptions: baseOptions,
    spawnImpl,
    timeoutMs,
  });

  // Node >= 20 refuses to spawn .bat/.cmd directly with shell:false (EINVAL).
  // On Windows with a batch wrapper, retry through cmd.exe (/d /s /c "...").
  if (attempt.errorCode === 'EINVAL' && isBatchFile(command, platform)) {
    const remaining = Math.max(1, hardDeadline - Date.now());
    const wrapped = cmdInvocation(command, args, env);
    attempt = await spawnAndCapture({
      spawnCommand: wrapped.command,
      spawnArgs: wrapped.args,
      spawnOptions: { ...baseOptions, windowsVerbatimArguments: true },
      spawnImpl,
      timeoutMs: remaining,
    });
  }

  const result = {
    ok: false,
    command,
    args: [...args],
    commandLine: buildCommandLine(command, args, platform),
    exitCode: attempt.exitCode,
    signal: attempt.signal,
    durationMs: elapsed(),
    timedOut: attempt.timedOut,
    error: attempt.error,
    stdout: attempt.stdout,
    stderr: attempt.stderr,
    outputTail: '',
  };
  // A build that exits from our own SIGTERM/SIGKILL is a timeout failure even
  // if the child's exit code happened to be 0 (or carried a signal).
  result.ok = !result.timedOut && !attempt.terminated && !result.error && result.exitCode === 0;

  let note = null;
  if (result.error) {
    note = `[portloop] ${result.error}`;
  } else if (result.timedOut) {
    note = `[portloop] Gradle timed out after ${timeoutMs}ms and was terminated.`;
  }
  result.outputTail = buildOutputTail(result.stdout, result.stderr, note);
  return result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function noGradleTriage(reason, target) {
  const gradleVersion = recommendedGradle(target);
  return {
    category: 'no-gradle',
    summary: reason,
    hints: [
      `Generate a Gradle wrapper in the project root: \`gradle wrapper --gradle-version ${gradleVersion}\` (recommended for target ${target}), then commit gradlew.bat and gradlew.`,
      'Or install Gradle and make sure `gradle` is on PATH, then re-run `portloop verify`.',
    ],
    locations: [],
  };
}

/**
 * Verify a Fabric mod project with a headless Gradle build (and optional game tests).
 *
 * @param {string} root project directory
 * @param {Object} [options]
 * @param {string} [options.target='26.4'] Minecraft target version (echoed back).
 * @param {number} [options.timeoutMs=600000] per-step timeout in milliseconds.
 * @param {boolean} [options.skipBuild=false] only run detection.
 * @param {boolean} [options.runGametest=false] also run the `runGameTest` task after a successful build.
 * @param {string|null} [options.gradleCommand=null] override the detected Gradle executable.
 * @param {Function|null} [options.spawnImpl=null] injectable spawn(command, args, options) for tests.
 * @returns {Promise<{ok:boolean, target:string, root:string, steps:Array<object>, triage:object|null}>}
 */
export async function verifyProject(root, options = {}) {
  const {
    target = '26.4',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    skipBuild = false,
    runGametest = false,
    gradleCommand = null,
    spawnImpl = null,
    env = process.env,
    platform = process.platform,
  } = options;
  const absRoot = path.resolve(root);
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  const gradle = resolveGradle({ root: absRoot, gradleCommand, env, platform });

  const detectStep = {
    name: 'detect',
    ok: Boolean(gradle.found),
    command: gradle.command ?? null,
    exitCode: null,
    durationMs: 0,
    outputTail: gradle.found ? '' : gradle.reason,
    timedOut: false,
  };

  if (!gradle.found) {
    return {
      ok: false,
      target,
      root: absRoot,
      steps: [detectStep],
      triage: noGradleTriage(gradle.reason, target),
    };
  }

  if (skipBuild) {
    return { ok: true, target, root: absRoot, steps: [detectStep], triage: null };
  }

  const spawnFn = typeof spawnImpl === 'function' ? spawnImpl : nodeSpawn;
  // Allow tests to pretend to be on another platform (fixture dirs have no
  // executable bit on Windows, so wrapper detection needs platform:'linux').
  const runPlatform = options.spawnPlatform ?? platform;
  const steps = [detectStep];
  const plan = [{ name: 'build', args: [...BUILD_ARGS] }];
  if (runGametest) plan.push({ name: 'gametest', args: [...GAMETEST_ARGS] });

  let failedResult = null;
  for (const planned of plan) {
    const run = await runGradleCommand({
      command: gradle.command,
      args: planned.args,
      cwd: absRoot,
      timeoutMs: effectiveTimeout,
      spawnImpl: spawnFn,
      platform: runPlatform,
      env,
    });
    steps.push({
      name: planned.name,
      ok: run.ok,
      command: run.commandLine,
      exitCode: run.exitCode,
      durationMs: run.durationMs,
      outputTail: run.outputTail,
      timedOut: run.timedOut,
    });
    if (!run.ok) {
      failedResult = run;
      break;
    }
  }

  return {
    ok: failedResult === null,
    target,
    root: absRoot,
    steps,
    triage: failedResult === null ? null : triageOutput(failedResult.stdout, failedResult.stderr),
  };
}
