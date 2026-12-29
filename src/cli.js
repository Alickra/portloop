/**
 * PortLoop CLI: hand-written argument parsing, human/JSON output and exit codes.
 *
 * Exit codes: 0 success, 1 scan errors / verify failure, 2 usage error.
 * With `--json`, stdout receives only JSON; all diagnostics go to stderr.
 *
 * Core modules are loaded lazily inside each command handler and can be
 * replaced for tests through `main(argv, { stdout, stderr, cwd, isTTY, env, deps })`
 * where `deps` may provide `scanProject`, `migrateProject`, `verifyProject`,
 * `renderReport` and `startMcpServer`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { LATEST_TARGET, VERSION_ORDER, resolveVersion } from './core/versions.js';

const DEFAULT_VERIFY_TIMEOUT_MS = 600000;
const FALLBACK_VERSION = '0.0.0';

/** @typedef {'value'|'bool'} OptionKind */

/** @type {Record<string, Record<string, OptionKind>>} */
const COMMAND_OPTIONS = {
  scan: { target: 'value', json: 'bool' },
  migrate: { target: 'value', 'dry-run': 'bool', json: 'bool' },
  verify: {
    target: 'value',
    timeout: 'value',
    'skip-build': 'bool',
    'run-gametest': 'bool',
    json: 'bool',
  },
  report: { target: 'value', out: 'value', json: 'bool' },
  mcp: {},
};

class UsageError extends Error {
  /**
   * @param {string} message
   * @param {string} [hint]
   */
  constructor(message, hint = "Run 'portloop --help' for usage.") {
    super(message);
    this.name = 'UsageError';
    this.hint = hint;
  }
}

/** @param {string} command */
function hintFor(command) {
  return `Run 'portloop ${command} --help' for usage.`;
}

let cachedVersion = null;

/** Read the CLI version from package.json (falls back to 0.0.0). */
function readVersion() {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const version = JSON.parse(raw)?.version;
    cachedVersion = typeof version === 'string' && version.length > 0 ? version : FALLBACK_VERSION;
  } catch {
    cachedVersion = FALLBACK_VERSION;
  }
  return cachedVersion;
}

/**
 * Parse argv into a help/version action or a normalized run command.
 * Supports `--key value`, `--key=value`, `--flag`, `-h`, `-v` and `--`.
 * @param {string[]} argv
 */
function parseCli(argv) {
  const version = readVersion();
  if (argv.length === 0) throw new UsageError('Missing command.');

  const first = argv[0];
  if (first === '-h' || first === '--help') return { kind: 'help', text: generalHelp(version) };
  if (first === '-v' || first === '--version') return { kind: 'version', text: version };
  if (first === 'help') {
    const target = argv[1];
    if (!target || target === '-h' || target === '--help') {
      return { kind: 'help', text: generalHelp(version) };
    }
    if (Object.prototype.hasOwnProperty.call(COMMAND_OPTIONS, target)) {
      return { kind: 'help', text: commandHelp(target, version) };
    }
    throw new UsageError(`Unknown command: '${target}'.`);
  }
  if (first.startsWith('-')) throw new UsageError(`Unknown option: ${first}.`);
  if (!Object.prototype.hasOwnProperty.call(COMMAND_OPTIONS, first)) {
    throw new UsageError(`Unknown command: '${first}'.`);
  }

  const command = first;
  const spec = COMMAND_OPTIONS[command];
  const hint = hintFor(command);
  /** @type {Record<string, string | true>} */
  const values = {};
  /** @type {string[]} */
  const positionals = [];
  let endOfOptions = false;

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (endOfOptions) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      endOfOptions = true;
      continue;
    }
    if (token === '-h' || token === '--help') {
      return { kind: 'help', text: commandHelp(command, version) };
    }
    if (token === '-v' || token === '--version') {
      return { kind: 'version', text: version };
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      const inline = eq === -1 ? undefined : token.slice(eq + 1);
      const kind = Object.prototype.hasOwnProperty.call(spec, name) ? spec[name] : null;
      if (!kind) {
        throw new UsageError(`Unknown option for '${command}': --${name}.`, hint);
      }
      if (kind === 'bool') {
        if (inline !== undefined) {
          throw new UsageError(`Option --${name} does not take a value.`, hint);
        }
        values[name] = true;
      } else {
        let value;
        if (inline !== undefined) {
          value = inline;
        } else {
          const next = argv[i + 1];
          if (next === undefined || (next.length > 1 && next.startsWith('-'))) {
            throw new UsageError(`Option --${name} requires a value.`, hint);
          }
          value = next;
          i += 1;
        }
        if (value === '') {
          throw new UsageError(`Option --${name} requires a non-empty value.`, hint);
        }
        values[name] = value;
      }
      continue;
    }
    if (token.length > 1 && token.startsWith('-')) {
      throw new UsageError(`Unknown option for '${command}': ${token}.`, hint);
    }
    positionals.push(token);
  }

  if (command === 'mcp') {
    if (positionals.length > 0) {
      throw new UsageError(`Unexpected argument: '${positionals[0]}'.`, hint);
    }
    return {
      kind: 'run',
      command,
      rootArg: null,
      target: null,
      targetRaw: null,
      json: false,
      dryRun: false,
      out: null,
      skipBuild: false,
      runGametest: false,
      timeoutMs: DEFAULT_VERIFY_TIMEOUT_MS,
      timeoutSet: false,
    };
  }

  if (positionals.length === 0 || positionals[0].trim() === '') {
    throw new UsageError('Missing required argument: <dir>.', hint);
  }
  if (positionals.length > 1) {
    throw new UsageError(`Unexpected argument: '${positionals[1]}'.`, hint);
  }
  const rootArg = positionals[0];

  const targetRaw = values.target !== undefined ? String(values.target) : LATEST_TARGET;
  const resolvedTarget = resolveVersion(targetRaw);
  if (!resolvedTarget) {
    throw new UsageError(
      `Unknown target version: '${targetRaw}'. Known targets: ${VERSION_ORDER.join(', ')}.`,
      hint,
    );
  }

  let timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS;
  let timeoutSet = false;
  if (values.timeout !== undefined) {
    const seconds = Number(values.timeout);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      throw new UsageError(
        `Invalid timeout: '${values.timeout}' (expected a positive number of seconds).`,
        hint,
      );
    }
    timeoutMs = Math.max(1, Math.round(seconds * 1000));
    timeoutSet = true;
  }

  const out = values.out !== undefined ? String(values.out) : null;
  if (out !== null && out.trim() === '') {
    throw new UsageError('Option --out requires a non-empty file path.', hint);
  }

  return {
    kind: 'run',
    command,
    rootArg,
    target: resolvedTarget.key,
    targetRaw,
    json: values.json === true,
    dryRun: values['dry-run'] === true,
    out,
    skipBuild: values['skip-build'] === true,
    runGametest: values['run-gametest'] === true,
    timeoutMs,
    timeoutSet,
  };
}

/**
 * Run the PortLoop CLI.
 * @param {string[]} argv arguments after the binary name (process.argv.slice(2))
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, cwd?: string, env?: NodeJS.ProcessEnv, isTTY?: boolean, deps?: Record<string, any> }} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv = [], io = {}) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  const cwd = io?.cwd ?? process.cwd();
  const env = io?.env ?? process.env;
  const isTTY = io?.isTTY !== undefined ? io.isTTY === true : stdout?.isTTY === true;
  const deps = io?.deps ?? {};
  const ctx = { stdout, stderr, cwd, env, isTTY, deps };
  const jsonRequested = args.includes('--json');

  try {
    const parsed = parseCli(args);
    if (parsed.kind === 'help') {
      stdout.write(ensureNewline(parsed.text));
      return 0;
    }
    if (parsed.kind === 'version') {
      stdout.write(`${parsed.text}\n`);
      return 0;
    }
    switch (parsed.command) {
      case 'mcp':
        return await runMcp(parsed, ctx);
      case 'scan':
        return await runScan(parsed, ctx);
      case 'migrate':
        return await runMigrate(parsed, ctx);
      case 'verify':
        return await runVerify(parsed, ctx);
      case 'report':
        return await runReport(parsed, ctx);
      default:
        throw new UsageError(`Unknown command: '${parsed.command}'.`);
    }
  } catch (err) {
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    if (err instanceof UsageError) {
      stderr.write(`Error: ${message}\n${err.hint}\n`);
      if (jsonRequested) writeJson(stdout, { ok: false, error: message });
      return 2;
    }
    stderr.write(`Error: ${message}\n`);
    if (jsonRequested) writeJson(stdout, { ok: false, error: message });
    return 1;
  }
}

/* ------------------------------------------------------------------ */
/* Command handlers                                                    */
/* ------------------------------------------------------------------ */

/**
 * Resolve and validate the project directory argument.
 * @param {string} rootArg
 * @param {{ cwd: string }} ctx
 */
function resolveRoot(rootArg, ctx) {
  const abs = path.resolve(ctx.cwd, rootArg);
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new UsageError(`Directory not found: ${rootArg}.`);
  }
  if (!stat.isDirectory()) throw new UsageError(`Not a directory: ${rootArg}.`);
  return abs;
}

async function runMcp(_parsed, ctx) {
  const startMcpServer = ctx.deps.startMcpServer ?? (await import('./mcp/server.js')).startMcpServer;
  await startMcpServer();
  return 0;
}

async function runScan(parsed, ctx) {
  const root = resolveRoot(parsed.rootArg, ctx);
  const scanProject = ctx.deps.scanProject ?? (await import('./core/scan.js')).scanProject;
  const result = await scanProject(root, { target: parsed.target });
  if (!result || typeof result !== 'object') throw new Error('scanProject returned no result');
  const counts = normalizeCounts(result);
  const failed = result.ok === false || counts.error > 0;
  if (parsed.json) {
    writeJson(ctx.stdout, result);
  } else {
    const style = makeStyle(shouldUseColor(ctx));
    ctx.stdout.write(formatScan(result, { style, rootArg: parsed.rootArg, target: parsed.target }));
  }
  return failed ? 1 : 0;
}

async function runMigrate(parsed, ctx) {
  const root = resolveRoot(parsed.rootArg, ctx);
  const migrateProject = ctx.deps.migrateProject ?? (await import('./core/migrate.js')).migrateProject;
  const result = await migrateProject(root, { target: parsed.target, dryRun: parsed.dryRun });
  if (!result || typeof result !== 'object') throw new Error('migrateProject returned no result');
  const failed = result.ok === false;
  if (parsed.json) {
    writeJson(ctx.stdout, result);
  } else {
    const style = makeStyle(shouldUseColor(ctx));
    ctx.stdout.write(
      formatMigration(result, {
        style,
        rootArg: parsed.rootArg,
        target: parsed.target,
        dryRun: parsed.dryRun,
      }),
    );
  }
  return failed ? 1 : 0;
}

async function runVerify(parsed, ctx) {
  const root = resolveRoot(parsed.rootArg, ctx);
  const verifyProject = ctx.deps.verifyProject ?? (await import('./core/verify.js')).verifyProject;
  const options = {
    target: parsed.target,
    timeoutMs: parsed.timeoutMs,
    skipBuild: parsed.skipBuild,
    runGametest: parsed.runGametest,
  };
  const result = await verifyProject(root, options);
  if (!result || typeof result !== 'object') throw new Error('verifyProject returned no result');
  const failed = result.ok !== true;
  if (parsed.json) {
    writeJson(ctx.stdout, result);
  } else {
    const style = makeStyle(shouldUseColor(ctx));
    ctx.stdout.write(
      formatVerify(result, { style, rootArg: parsed.rootArg, target: parsed.target, options }),
    );
  }
  return failed ? 1 : 0;
}

async function runReport(parsed, ctx) {
  const root = resolveRoot(parsed.rootArg, ctx);
  const target = parsed.target;
  const scanProject = ctx.deps.scanProject ?? (await import('./core/scan.js')).scanProject;
  const scanResult = await scanProject(root, { target });
  if (!scanResult || typeof scanResult !== 'object') throw new Error('scanProject returned no result');

  // Compute the planned migration without touching the project so the report
  // can include the changes table and manual checklist.
  let migration = null;
  try {
    const migrateProject = ctx.deps.migrateProject ?? (await import('./core/migrate.js')).migrateProject;
    migration = await migrateProject(root, { target, dryRun: true, write: false });
  } catch (err) {
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    ctx.stderr.write(`Warning: could not compute planned migration: ${message}\n`);
    migration = null;
  }

  const renderReport = ctx.deps.renderReport ?? (await import('./core/report.js')).renderReport;
  const rendered = await renderReport(scanResult, migration);
  if (typeof rendered !== 'string') throw new Error('renderReport did not return a Markdown string');

  let outAbs = null;
  if (parsed.out !== null) {
    outAbs = path.resolve(ctx.cwd, parsed.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, ensureNewline(rendered), 'utf8');
  }

  if (parsed.json) {
    writeJson(ctx.stdout, {
      ok: true,
      root,
      target,
      out: outAbs,
      markdown: rendered,
      scan: scanResult,
      migration,
    });
  } else if (outAbs !== null) {
    ctx.stdout.write(`Report written to ${outAbs}\n`);
  } else {
    ctx.stdout.write(ensureNewline(rendered));
  }
  return 0;
}

/* ------------------------------------------------------------------ */
/* Small utilities                                                     */
/* ------------------------------------------------------------------ */

function ensureNewline(text) {
  const value = String(text);
  return value.endsWith('\n') ? value : `${value}\n`;
}

function writeJson(stream, value) {
  const text = JSON.stringify(value === undefined ? null : value, null, 2);
  stream.write(`${text}\n`);
}

function makeStyle(enabled) {
  const wrap = (code) => (value) => (enabled ? `\u001b[${code}m${value}\u001b[0m` : String(value));
  return {
    bold: wrap('1'),
    dim: wrap('2'),
    red: wrap('31'),
    green: wrap('32'),
    yellow: wrap('33'),
    cyan: wrap('36'),
  };
}

function shouldUseColor(ctx) {
  if (ctx.isTTY !== true) return false;
  const noColor = ctx.env?.NO_COLOR;
  if (typeof noColor === 'string' && noColor !== '') return false;
  return true;
}

function plural(count) {
  return count === 1 ? '' : 's';
}

function padRight(text, width) {
  return String(text).padEnd(width, ' ');
}

function display(value) {
  return value === undefined || value === null || value === '' ? 'unknown' : String(value);
}

function formatLocation(item) {
  if (!item || !item.file) return '';
  const line = item.line;
  return line !== undefined && line !== null && line !== '' ? `${item.file}:${line}` : String(item.file);
}

function projectLabel(root, rootArg) {
  if (rootArg && rootArg !== '.') return rootArg;
  if (root) return path.basename(String(root)) || String(root);
  return '.';
}

function normalizeCounts(result) {
  const issues = Array.isArray(result?.issues) ? result.issues : [];
  const counts = result?.counts && typeof result.counts === 'object' ? result.counts : {};
  const fallback = (severity) => issues.filter((issue) => issue?.severity === severity).length;
  const toCount = (value, fb) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : fb;
  };
  return {
    error: toCount(counts.error, fallback('error')),
    warn: toCount(counts.warn, fallback('warn')),
    info: toCount(counts.info, fallback('info')),
  };
}

function withRecommended(actual, recommended) {
  if (actual === undefined || actual === null || actual === '') return 'unknown';
  const text = String(actual);
  if (recommended === undefined || recommended === null || recommended === '') return text;
  return text === String(recommended) ? text : `${text} (recommended ${recommended})`;
}

/* ------------------------------------------------------------------ */
/* Human-readable formatters                                           */
/* ------------------------------------------------------------------ */

function formatScan(result, { style, rootArg, target }) {
  const project = result?.project && typeof result.project === 'object' ? result.project : {};
  const issues = Array.isArray(result?.issues)
    ? result.issues.filter((issue) => issue && typeof issue === 'object')
    : [];
  const counts = normalizeCounts(result);
  const targetName = result?.target ?? target;
  const targetInfo = resolveVersion(targetName)?.info ?? null;
  const lines = [];

  lines.push(
    `${style.bold('portloop scan')}  ${projectLabel(result?.root, rootArg)}  ${style.dim(`(target ${targetName})`)}`,
  );
  lines.push('');
  lines.push(style.bold('Project'));

  const rows = [];
  const mcSuffix =
    project.minecraftVersion && targetName && String(project.minecraftVersion) !== String(targetName)
      ? ` -> ${targetName}`
      : '';
  rows.push(['Minecraft', `${display(project.minecraftVersion)}${mcSuffix}`]);
  rows.push(['Loader', withRecommended(project.loaderVersion, targetInfo?.loader)]);
  rows.push(['Loom', withRecommended(project.loomVersion, targetInfo?.loom)]);
  rows.push(['Gradle', withRecommended(project.gradleVersion, targetInfo?.gradle)]);
  rows.push(['Java', withRecommended(project.javaRelease, targetInfo?.java)]);
  let mappings;
  if (project.mappings !== undefined && project.mappings !== null) {
    mappings = String(project.mappings);
    if (project.hasYarn === true && mappings !== 'yarn') mappings = `${mappings} (yarn)`;
  } else {
    mappings = project.hasYarn === true ? 'yarn' : 'unknown';
  }
  rows.push(['Mappings', mappings]);
  const modValue = project.modId
    ? `${project.modId}${project.modVersion ? ` @ ${project.modVersion}` : ''}`
    : 'unknown';
  rows.push(['Mod', modValue]);
  const keyWidth = Math.max(...rows.map(([key]) => key.length));
  for (const [key, value] of rows) lines.push(`  ${padRight(key, keyWidth)}  ${value}`);

  lines.push('');
  lines.push(
    `${style.bold('Issues')}  ${counts.error} error${plural(counts.error)}, ${counts.warn} warning${plural(counts.warn)}, ${counts.info} info`,
  );
  lines.push('');

  const groups = [
    ['error', 'Errors', 'ERROR', style.red],
    ['warn', 'Warnings', 'WARN', style.yellow],
    ['info', 'Info', 'INFO', style.cyan],
  ];
  let printedAny = false;
  for (const [severity, heading, tag, color] of groups) {
    const group = issues.filter((issue) => (issue.severity ?? 'info') === severity);
    if (group.length === 0) continue;
    if (printedAny) lines.push('');
    printedAny = true;
    lines.push(`  ${style.bold(`${heading} (${group.length})`)}`);
    for (const issue of group) {
      const id = issue.id ? padRight(issue.id, 6) : '      ';
      const location = formatLocation(issue);
      const message = issue.message ?? issue.title ?? '';
      lines.push(
        `  ${color(tag)}  ${id} ${location ? `${location}  ` : ''}${message}`.replace(/\s+$/, ''),
      );
      if (issue.suggestion) lines.push(`         ${style.dim('fix:')} ${issue.suggestion}`);
    }
  }
  if (!printedAny) lines.push('  No issues found.');

  lines.push('');
  const ready = result?.ok !== false && counts.error === 0;
  if (ready) {
    lines.push(`  ${style.green(style.bold('READY'))}  no blocking issues for ${targetName}.`);
  } else {
    const detail =
      counts.error > 0 ? `${counts.error} error${plural(counts.error)}` : 'blocking issues remain';
    lines.push(
      `  ${style.red(style.bold('NOT READY'))}  ${detail} for ${targetName}. Run 'portloop migrate ${rootArg}' to start fixing.`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function formatMigration(result, { style, rootArg, target, dryRun }) {
  const changes = Array.isArray(result?.changes)
    ? result.changes.filter((change) => change && typeof change === 'object')
    : [];
  const manual = Array.isArray(result?.manual)
    ? result.manual.filter((item) => item && typeof item === 'object')
    : [];
  const targetName = result?.target ?? target;
  const lines = [];

  lines.push(
    `${style.bold('portloop migrate')}  ${projectLabel(result?.root, rootArg)}  ${style.dim(`(target ${targetName}${dryRun ? ', dry run' : ''})`)}`,
  );
  lines.push('');

  if (changes.length === 0) {
    lines.push('  No changes needed - the project already matches the migration rules.');
  } else {
    const reportedFiles = Array.isArray(result?.filesChanged)
      ? result.filesChanged.filter(Boolean)
      : [];
    const derivedFiles = [
      ...new Set(
        changes
          .filter((change) => change.applied === true || dryRun)
          .map((change) => change.file)
          .filter(Boolean),
      ),
    ];
    const files = reportedFiles.length > 0 ? reportedFiles : derivedFiles;
    lines.push(
      `  ${style.bold('Changes')}  (${changes.length} in ${files.length} file${plural(files.length)})`,
    );
    for (const change of changes) {
      const applied = change.applied === true;
      const status = applied
        ? style.green('applied')
        : dryRun
          ? style.cyan('planned')
          : style.yellow('skipped');
      const location = formatLocation(change);
      const kind = change.kind ? `${style.dim(`[${change.kind}]`)} ` : '';
      const description = change.description ?? '';
      lines.push(
        `    [${status}] ${location ? `${location}  ` : ''}${kind}${description}`.replace(/\s+$/, ''),
      );
    }
    lines.push('');
    if (dryRun) {
      lines.push(
        `  Would change ${files.length} file${plural(files.length)} (${changes.length} change${plural(changes.length)}).`,
      );
    } else {
      lines.push(
        `  Changed ${files.length} file${plural(files.length)} (${changes.length} change${plural(changes.length)}).`,
      );
    }
  }

  if (manual.length > 0) {
    lines.push('');
    lines.push(`  ${style.bold('Manual follow-up')} (${manual.length})`);
    for (const item of manual) {
      const location = formatLocation(item);
      const reason = item.reason ?? item.description ?? item.message ?? '';
      lines.push(`    - ${location ? `${location}  ` : ''}${reason}`.replace(/\s+$/, ''));
    }
  }

  lines.push('');
  if (result?.ok === false) {
    lines.push(
      `  ${style.red(style.bold('FAILED'))}  ${result.error ?? result.message ?? 'migration did not complete'}`,
    );
  } else if (dryRun) {
    lines.push(
      `  ${style.cyan('Dry run')}  no files were written. Re-run 'portloop migrate ${rootArg}' without --dry-run to apply.`,
    );
  } else {
    lines.push(`  ${style.green(style.bold('Done'))}  Next: portloop verify ${rootArg}`);
  }
  lines.push('');
  return lines.join('\n');
}

function formatVerify(result, { style, rootArg, target, options }) {
  const steps = Array.isArray(result?.steps)
    ? result.steps.filter((step) => step && typeof step === 'object')
    : [];
  const targetName = result?.target ?? target;
  const lines = [];

  lines.push(
    `${style.bold('portloop verify')}  ${projectLabel(result?.root, rootArg)}  ${style.dim(`(target ${targetName})`)}`,
  );
  lines.push('');
  if (steps.length === 0) {
    lines.push(`  ${style.yellow('No verification steps were run.')}`);
  }
  for (const step of steps) {
    const skipped = step.skipped === true || step.status === 'skipped';
    const ok = step.ok === true;
    const tag = skipped ? style.dim('SKIP') : ok ? style.green('PASS') : style.red('FAIL');
    const name = padRight(String(step.name ?? 'step'), 8);
    const duration = Number.isFinite(step.durationMs) ? `${Math.max(0, Math.round(step.durationMs))}ms` : '';
    const exit =
      step.exitCode !== undefined && step.exitCode !== null ? ` (exit ${step.exitCode})` : '';
    const command = step.command ? `  ${step.command}` : '';
    lines.push(
      `  [${tag}] ${name}${duration ? `  ${duration}` : ''}${command}${exit}`.replace(/\s+$/, ''),
    );
    if (!skipped && !ok && step.outputTail) {
      const tailLines = String(step.outputTail).replace(/\r/g, '').trimEnd().split('\n');
      const shown = tailLines.slice(-12);
      if (tailLines.length > shown.length) {
        lines.push(`      ${style.dim(`... ${tailLines.length - shown.length} earlier line(s) omitted`)}`);
      }
      for (const tailLine of shown) lines.push(`      ${style.dim(tailLine)}`);
    }
  }
  if (options?.skipBuild && !steps.some((step) => step.name === 'build')) {
    lines.push(`  ${style.dim('Build skipped (--skip-build).')}`);
  }
  if (options?.runGametest && !steps.some((step) => /game/i.test(String(step.name ?? '')))) {
    lines.push(`  ${style.dim('Game test step was not run.')}`);
  }

  lines.push('');
  if (result?.ok === true) {
    lines.push(`  ${style.green(style.bold('VERIFY PASSED'))}  all verification steps succeeded for ${targetName}.`);
  } else {
    lines.push(
      `  ${style.red(style.bold('VERIFY FAILED'))}  verification failed${result?.triage ? '; see triage below' : ''}.`,
    );
  }

  const triage = result?.triage;
  if (triage && typeof triage === 'object') {
    lines.push('');
    const summary = triage.summary ? ` - ${triage.summary}` : '';
    lines.push(`  ${style.bold('Triage')}  ${style.cyan(triage.category ?? 'unknown')}${summary}`);
    const hints = Array.isArray(triage.hints) ? triage.hints.filter(Boolean) : [];
    if (hints.length > 0) {
      lines.push('  Hints:');
      for (const hint of hints) lines.push(`    - ${hint}`);
    }
    const locations = Array.isArray(triage.locations) ? triage.locations.filter(Boolean) : [];
    if (locations.length > 0) {
      lines.push('  Locations:');
      for (const location of locations) {
        const where = formatLocation(location);
        const message = location.message ?? '';
        lines.push(`    - ${where ? `${where}  ` : ''}${message}`.replace(/\s+$/, ''));
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Help text                                                           */
/* ------------------------------------------------------------------ */

function generalHelp(version) {
  return `portloop ${version} - migrate Fabric mods to Minecraft 26.x and prove they still run

Usage:
  portloop scan <dir> [--target ${LATEST_TARGET}] [--json]
  portloop migrate <dir> [--target ${LATEST_TARGET}] [--dry-run] [--json]
  portloop verify <dir> [--target ${LATEST_TARGET}] [--timeout <sec>] [--skip-build] [--run-gametest] [--json]
  portloop report <dir> [--target ${LATEST_TARGET}] [--out <file>] [--json]
  portloop mcp
  portloop --help | -h
  portloop --version | -v

Commands:
  scan      Read-only audit of a Fabric mod against a Minecraft target (exit 1 when errors exist)
  migrate   Apply the mechanical 26.x migration (idempotent, atomic writes; --dry-run previews)
  verify    Run the Gradle build headlessly and triage failures
  report    Render a Markdown migration report, optionally written to --out <file>
  mcp       Start the stdio MCP server (newline-delimited JSON-RPC 2.0)

Options:
  --target <ver>   Target Minecraft version (default: ${LATEST_TARGET}; known: ${VERSION_ORDER.join(', ')})
  --json           Print pure JSON to stdout (diagnostics go to stderr)
  --dry-run        migrate: compute changes without writing files
  --out <file>     report: write Markdown to <file> and print its path
  --timeout <sec>  verify: Gradle timeout in seconds (default: 600)
  --skip-build     verify: only detect Gradle, skip the build
  --run-gametest   verify: also run the runGameTest task
  -h, --help       Show help
  -v, --version    Show version

Exit codes: 0 success, 1 scan errors or verify failure, 2 usage error.
`;
}

const COMMAND_HELP = {
  scan: {
    summary: 'Read-only audit of a Fabric mod project against a target Minecraft version.',
    usage: `portloop scan <dir> [--target ${LATEST_TARGET}] [--json]`,
    options: [
      ['--target <ver>', `Target Minecraft version (default: ${LATEST_TARGET}; known: ${VERSION_ORDER.join(', ')})`],
      ['--json', 'Print the scan result as pure JSON to stdout'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Exit code: 0 when no errors are found, 1 when scan errors exist, 2 on usage errors.'],
  },
  migrate: {
    summary: 'Apply the mechanical Minecraft 26.x migration to a Fabric mod project.',
    usage: `portloop migrate <dir> [--target ${LATEST_TARGET}] [--dry-run] [--json]`,
    options: [
      ['--target <ver>', `Target Minecraft version (default: ${LATEST_TARGET})`],
      ['--dry-run', 'Compute changes and the manual checklist without writing any files'],
      ['--json', 'Print the migration result as pure JSON to stdout'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Idempotent: running it on an already migrated project produces no changes.'],
  },
  verify: {
    summary: 'Run the Gradle build headlessly and triage failures.',
    usage: `portloop verify <dir> [--target ${LATEST_TARGET}] [--timeout <sec>] [--skip-build] [--run-gametest] [--json]`,
    options: [
      ['--target <ver>', `Target Minecraft version (default: ${LATEST_TARGET})`],
      ['--timeout <sec>', 'Build timeout in seconds (default: 600)'],
      ['--skip-build', 'Only detect Gradle, do not run the build'],
      ['--run-gametest', 'Also run the runGameTest task'],
      ['--json', 'Print the verification result as pure JSON to stdout'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Exit code: 0 when verification passes, 1 when it fails, 2 on usage errors.'],
  },
  report: {
    summary: 'Render a Markdown migration report for a Fabric mod project.',
    usage: `portloop report <dir> [--target ${LATEST_TARGET}] [--out <file>] [--json]`,
    options: [
      ['--target <ver>', `Target Minecraft version (default: ${LATEST_TARGET})`],
      ['--out <file>', 'Write the Markdown report to <file> and print the written path'],
      ['--json', 'Print a JSON object containing the Markdown report and scan data'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Planned migration changes are computed with a dry run, so no project files are modified.'],
  },
  mcp: {
    summary: 'Start the PortLoop stdio MCP server (newline-delimited JSON-RPC 2.0).',
    usage: 'portloop mcp',
    options: [['-h, --help', 'Show this help']],
    notes: [
      'Tools: portloop_scan, portloop_migrate (supports dryRun), portloop_verify, portloop_report.',
      'stdout carries JSON-RPC messages only; logs go to stderr.',
    ],
  },
};

function commandHelp(command, version) {
  const info = COMMAND_HELP[command];
  const optionWidth = Math.max(...info.options.map(([flag]) => flag.length));
  const lines = [
    `portloop ${command} - ${info.summary}`,
    '',
    'Usage:',
    `  ${info.usage}`,
    '',
    'Options:',
    ...info.options.map(([flag, desc]) => `  ${padRight(flag, optionWidth)}  ${desc}`),
  ];
  if (info.notes && info.notes.length > 0) {
    lines.push('', 'Notes:', ...info.notes.map((note) => `  ${note}`));
  }
  lines.push('', `portloop ${version}`, '');
  return lines.join('\n');
}
