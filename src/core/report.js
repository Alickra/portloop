/**
 * PortLoop Markdown report renderer.
 *
 * Contract: docs/ARCH.md ("report.js (Agent B)").
 *
 * `renderReport(scan, migration)` turns a `scanProject()` result (and,
 * optionally, a `migrateProject()` result) into a deterministic Markdown
 * document. The only non-deterministic element is the current date — pass
 * `options.date` (ISO `YYYY-MM-DD`) to pin it in tests.
 *
 * Sections:
 *   1. Title + date + target
 *   2. TL;DR (counts, ready or not)
 *   3. Project table (MC / Loader / Loom / Gradle / Java / Mappings / mod id)
 *   4. Issues grouped by severity with file:line, why, fix
 *   5. Migration changes table + manual checklist (when `migration` is given)
 *   6. Next steps with exact `portloop migrate` / `portloop verify` commands
 */

const SEVERITY_ORDER = ['error', 'warn', 'info'];

const SEVERITY_LABELS = {
  error: 'Errors',
  warn: 'Warnings',
  info: 'Info',
};

const SEVERITY_ICONS = {
  error: '✗',
  warn: '!',
  info: 'i',
};

/**
 * Escape a value for use inside a Markdown table cell. Pipes would otherwise
 * split the cell; newlines would break the row.
 * @param {unknown} value
 */
export function escapeTableCell(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|');
}

function codeSpan(value) {
  const text = String(value ?? '');
  if (!text) return '';
  // Inline code spans containing a backtick need a longer fence.
  if (text.includes('`')) return `\`\` ${text.replace(/`/g, '')} \`\``;
  return `\`${text}\``;
}

function normalizeTarget(scan) {
  return scan && typeof scan.target === 'string' && scan.target.trim() ? scan.target.trim() : '26.4';
}

function formatDate(date) {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date.trim())) {
    return date.trim().slice(0, 10);
  }
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  if (Number.isNaN(d.getTime())) return 'unknown';
  // Local calendar date (the reader's "today"), not the UTC date.
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function locationLabel(issue) {
  if (issue.file && issue.line) return `${issue.file}:${issue.line}`;
  if (issue.file) return issue.file;
  return '(project)';
}

function issueFix(issue) {
  if (issue.suggestion) return String(issue.suggestion);
  if (issue.fix) return String(issue.fix);
  switch (issue.severity) {
    case 'error':
      return 'Resolve before migrating to the target version.';
    case 'warn':
      return 'Recommended before the next release.';
    default:
      return 'No action required.';
  }
}

function issueWhy(issue) {
  return issue.message ? String(issue.message) : '(no description)';
}

function projectFacts(scan) {
  const p = (scan && scan.project) || {};
  const mc = p.minecraftVersion ?? 'unknown';
  const loader = p.loaderVersion ?? 'unknown';
  const loom = p.loomVersion ?? 'unknown';
  const gradle = p.gradleVersion ?? 'unknown';
  const java = p.javaRelease !== null && p.javaRelease !== undefined ? `Java ${p.javaRelease}` : 'unknown';
  const mappings = p.mappings ?? 'unknown';
  const modId = p.modId ?? 'unknown';
  const modIdLabel = p.modId && p.modVersion ? `${p.modId} (${p.modVersion})` : modId;
  return {
    rows: [
      ['Minecraft', mc],
      ['Fabric Loader', loader],
      ['Loom', loom],
      ['Gradle wrapper', gradle],
      ['Java', java],
      ['Mappings', mappings],
      ['Mod id', modIdLabel],
    ],
    mc,
    loader,
    loom,
    gradle,
    java,
    mappings,
    modId,
  };
}

function issueCounts(scan) {
  const issues = Array.isArray(scan && scan.issues) ? scan.issues : [];
  const computed = { error: 0, warn: 0, info: 0 };
  for (const issue of issues) {
    if (Object.prototype.hasOwnProperty.call(computed, issue.severity)) computed[issue.severity] += 1;
  }
  if (scan && scan.counts && typeof scan.counts === 'object') {
    for (const key of SEVERITY_ORDER) {
      if (typeof scan.counts[key] === 'number') computed[key] = scan.counts[key];
    }
  }
  return computed;
}

function renderIssueList(issues) {
  const lines = [];
  for (const issue of issues) {
    const icon = SEVERITY_ICONS[issue.severity] ?? '-';
    const id = issue.id ? `[${issue.id}] ` : '';
    lines.push(`- ${icon} **${id}${locationLabel(issue)}** — ${issueWhy(issue)}`);
    if (issue.category) {
      lines.push(`  - Category: ${codeSpan(issue.category)}`);
    }
    lines.push(`  - Fix: ${issueFix(issue)}`);
  }
  return lines;
}

/**
 * Render a Markdown report from a scan result and optional migration result.
 *
 * @param {object} scan result of `scanProject()`
 * @param {object|null} [migration] result of `migrateProject()` (optional)
 * @param {{ date?: string|Date }} [options] optional overrides (date for deterministic tests)
 * @returns {string} Markdown
 */
export function renderReport(scan, migration = null, options = {}) {
  if (!scan || typeof scan !== 'object') {
    throw new TypeError('renderReport(scan, migration): scan must be a scanProject() result');
  }

  const target = normalizeTarget(scan);
  const date = formatDate(options && options.date ? options.date : new Date());
  const counts = issueCounts(scan);
  const issues = Array.isArray(scan.issues) ? scan.issues : [];
  const facts = projectFacts(scan);
  const ready = counts.error === 0;
  const projectName = (() => {
    const root = scan.root ? String(scan.root).replace(/[\\/]+$/, '') : '';
    const base = root.split(/[\\/]/).pop();
    return base || facts.modId || 'project';
  })();

  const out = [];

  out.push(`# PortLoop migration report — ${projectName}`);
  out.push('');
  out.push(`**Date:** ${date}  `);
  out.push(`**Target:** Minecraft ${target}  `);
  if (scan.root) out.push(`**Project:** ${codeSpan(scan.root)}`);
  out.push('');

  /* ------------------------------ TL;DR ------------------------------ */
  out.push('## TL;DR');
  out.push('');
  if (ready) {
    out.push(`**Ready to migrate:** yes — no errors found for Minecraft ${target}.`);
  } else {
    out.push(
      `**Ready to migrate:** no — ${counts.error} error${counts.error === 1 ? '' : 's'} must be fixed before moving to Minecraft ${target}.`,
    );
  }
  out.push('');
  out.push(`- Errors: **${counts.error}**`);
  out.push(`- Warnings: **${counts.warn}**`);
  out.push(`- Info: **${counts.info}**`);
  out.push(`- Total issues: **${issues.length}**`);
  out.push('');

  /* ---------------------------- Project table ------------------------ */
  out.push('## Project');
  out.push('');
  out.push('| Property | Value |');
  out.push('| --- | --- |');
  for (const [label, value] of facts.rows) {
    out.push(`| ${escapeTableCell(label)} | ${escapeTableCell(value)} |`);
  }
  out.push('');

  /* ------------------------------ Issues ----------------------------- */
  out.push('## Issues');
  out.push('');
  if (issues.length === 0) {
    out.push(`No compatibility issues detected. The project looks ready for Minecraft ${target}.`);
    out.push('');
  } else {
    for (const severity of SEVERITY_ORDER) {
      const group = issues.filter((issue) => issue.severity === severity);
      if (group.length === 0) continue;
      out.push(`### ${SEVERITY_LABELS[severity]} (${group.length})`);
      out.push('');
      out.push(...renderIssueList(group));
      out.push('');
    }
    const other = issues.filter((issue) => !SEVERITY_ORDER.includes(issue.severity));
    if (other.length > 0) {
      out.push(`### Other (${other.length})`);
      out.push('');
      out.push(...renderIssueList(other));
      out.push('');
    }
  }

  /* ----------------------------- Migration ---------------------------- */
  if (migration && typeof migration === 'object') {
    const changes = Array.isArray(migration.changes) ? migration.changes : [];
    const manual = Array.isArray(migration.manual)
      ? migration.manual
      : changes.filter((c) => c && c.kind === 'manual');
    const appliedCount = changes.filter((c) => c && c.applied).length;

    out.push('## Migration changes');
    out.push('');
    out.push(
      `Migration ${migration.ok === false ? 'incomplete' : 'completed'} for target ${migration.target ?? target}: ${appliedCount} of ${changes.length} change${changes.length === 1 ? '' : 's'} applied.`,
    );
    out.push('');
    if (changes.length === 0) {
      out.push('No file changes were needed.');
      out.push('');
    } else {
      out.push('| File | Line | Kind | Change | Applied |');
      out.push('| --- | --- | --- | --- | --- |');
      for (const change of changes) {
        const line = change && change.line !== undefined && change.line !== null ? String(change.line) : '';
        out.push(
          `| ${escapeTableCell(change?.file ?? '')} | ${escapeTableCell(line)} | ${escapeTableCell(change?.kind ?? '')} | ${escapeTableCell(change?.description ?? '')} | ${change?.applied ? 'yes' : 'no'} |`,
        );
      }
      out.push('');
    }

    out.push('## Manual checklist');
    out.push('');
    if (manual.length === 0) {
      out.push('No manual follow-up items.');
      out.push('');
    } else {
      for (const item of manual) {
        const loc = item?.file
          ? item.line
            ? `${item.file}:${item.line}`
            : `${item.file}`
          : '(project)';
        out.push(`- [ ] ${codeSpan(loc)} — ${item?.reason ?? item?.description ?? 'Review manually.'}`);
      }
      out.push('');
    }
  }

  /* ---------------------------- Next steps ---------------------------- */
  out.push('## Next steps');
  out.push('');
  const commandTarget = /^[0-9]/.test(target) ? target : '26.4';
  // Quote when the path contains whitespace or backslashes so the printed
  // command remains copy-pasteable in cmd, PowerShell and POSIX shells.
  const rootArg = scan.root
    ? ` ${/[\s\\]/.test(scan.root) ? `"${scan.root}"` : scan.root}`
    : ' <dir>';
  const hasMigration = Boolean(migration && typeof migration === 'object');
  if (hasMigration) {
    if (ready) {
      out.push(`1. Review the manual checklist above and apply any unchecked items.`);
    } else {
      out.push(`1. Fix the remaining errors listed above (see the per-issue Fix lines).`);
    }
    out.push(`2. Run ${codeSpan(`portloop migrate${rootArg} --target ${commandTarget} --dry-run`)} to confirm no further automatic changes remain.`);
    out.push(`3. Run ${codeSpan(`portloop verify${rootArg} --target ${commandTarget}`)} to confirm the project builds on Minecraft ${commandTarget}.`);
    out.push(`4. Run ${codeSpan(`portloop scan${rootArg} --target ${commandTarget}`)} and repeat until 0 errors remain.`);
    out.push(`5. Run ${codeSpan(`portloop report${rootArg} --target ${commandTarget}`)} to refresh this report.`);
  } else if (!ready) {
    out.push(`1. Fix the errors listed above (see the per-issue Fix lines).`);
    out.push(`2. Run ${codeSpan(`portloop migrate${rootArg} --target ${commandTarget}`)} to apply the automatic changes.`);
    out.push(`3. Run ${codeSpan(`portloop verify${rootArg} --target ${commandTarget}`)} to confirm the project builds on Minecraft ${commandTarget}.`);
    out.push(`4. Re-run ${codeSpan(`portloop scan${rootArg} --target ${commandTarget}`)} and repeat until 0 errors remain.`);
  } else {
    out.push(`1. Run ${codeSpan(`portloop migrate${rootArg} --target ${commandTarget}`)} to apply the automatic changes.`);
    out.push(`2. Run ${codeSpan(`portloop verify${rootArg} --target ${commandTarget}`)} to confirm the project builds on Minecraft ${commandTarget}.`);
    out.push(`3. Run ${codeSpan(`portloop report${rootArg} --target ${commandTarget}`)} to refresh this report.`);
  }
  out.push('');

  return out.join('\n');
}

export default renderReport;
