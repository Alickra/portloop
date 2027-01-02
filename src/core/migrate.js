/**
 * PortLoop migration engine (agent A).
 *
 * migrateProject(root, { target, dryRun, write })
 *   - Applies the mechanical 1.21.x (Yarn) -> 26.x (Mojang mappings) migration
 *     described in docs/ARCH.md ("migrate.js" contract, rules 1-9).
 *   - Read-only when `dryRun: true` or `write: false`.
 *   - Atomic writes (temp file + rename, unlink fallback on Windows).
 *   - Idempotent: a second run over an already migrated project yields zero
 *     applied changes.
 *   - Anything that cannot be renamed safely lands in `manual`.
 *
 * Source renames come from src/data/fabric-api-26.1-renames.json. Only safe,
 * unambiguous replacements are applied: full-qualified names, simple names of
 * Fabric API classes, qualified nested types, and members explicitly bound to
 * a known owning Fabric API class (e.g. `ClientTickEvents.END_WORLD_TICK`).
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  LATEST_TARGET,
  VERSION_ORDER,
  resolveVersion,
  isAtLeast,
  requiresBlaze3d,
  recommendedGradle,
  recommendedLoom,
  recommendedLoader,
  recommendedFabricApi,
  recommendedJava,
} from './versions.js';
import { loadProject, tryReadText } from './project.js';
import { YARN_VANILLA_CLASS_RENAMES } from './vanilla-renames.js';

/* ------------------------------------------------------------------ */
/* Rename dataset tables                                               */
/* ------------------------------------------------------------------ */

const RENAME_DATA = JSON.parse(
  fs.readFileSync(new URL('../data/fabric-api-26.1-renames.json', import.meta.url), 'utf8'),
);

/** Owner leaf names that are too generic to bind a bare `Owner.member` match. */
const GENERIC_OWNER_LEAVES = new Set([
  'Context',
  'Factory',
  'Load',
  'Unload',
  'Client',
  'Register',
  'Unregister',
  'Living',
  'Mob',
  'Builder',
  'Entry',
  'RegistrationHelper',
  'ExtendedFactory',
  'BuildCallback',
  'ExclusionsCallback',
  'AliasGroupBuilder',
  'ModifyEntries',
  'ModifyEntriesAll',
  'AfterEntityChange',
  'AfterPlayerChange',
]);

function buildRenameTables(data) {
  const entries = (data.classRenames ?? []).filter((r) => {
    if (!r || typeof r.old !== 'string' || typeof r.new !== 'string') return false;
    if (!r.old.includes('.') || !r.new.includes('.')) return false;
    if (r.old.endsWith('package-info') || r.new.endsWith('package-info')) return false;
    // Field-like entries (e.g. ColorProviderRegistry.BLOCK -> BlockColorRegistry)
    // have a non-qualified `new` and are excluded by the `.` check above.
    const parts = r.old.split('$');
    if (parts.length > 2) return false;
    const leaf = r.old.split(/[.$]/).pop();
    if (!leaf || /^\d+$/.test(leaf)) return false;
    return true;
  });

  const directFqn = new Map(entries.map((r) => [r.old, r.new]));
  const resolveFqn = (fqn) => {
    let cur = fqn;
    const seen = new Set();
    while (directFqn.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = directFqn.get(cur);
    }
    return cur;
  };

  // 1. Full qualified names (both `Outer$Inner` and `Outer.Inner` spellings).
  const fqnMap = new Map();
  for (const r of entries) {
    const finalFqn = resolveFqn(r.old);
    fqnMap.set(r.old, finalFqn);
    if (r.old.includes('$')) {
      fqnMap.set(r.old.replace(/\$/g, '.'), finalFqn.replace(/\$/g, '.'));
    }
  }

  // 2. Qualified nested-type references (`Outer.Inner` / `Outer$Inner`).
  const nestedMap = new Map();
  for (const r of entries) {
    if (!r.old.includes('$')) continue;
    const [oldOuter, oldInner] = r.old.split('$');
    const finalFqn = resolveFqn(r.old);
    const finalParts = finalFqn.split('$');
    const newOuter = finalParts[0];
    const newInner = finalParts[1] ?? finalFqn.split('.').pop();
    const oldOuterLeaf = oldOuter.split('.').pop();
    const newOuterLeaf = newOuter.split('.').pop();
    for (const outer of new Set([oldOuterLeaf, newOuterLeaf])) {
      for (const sep of ['.', '$']) {
        const key = `${outer}${sep}${oldInner}`;
        const val = `${newOuterLeaf}${sep}${newInner}`;
        if (key !== val) nestedMap.set(key, val);
      }
    }
  }

  // 3. Simple names of top-level Fabric API classes.
  const simpleMap = new Map();
  for (const r of entries) {
    if (r.old.includes('$')) continue;
    const oldLeaf = r.old.split('.').pop();
    const newLeaf = resolveFqn(r.old).split('.').pop();
    if (oldLeaf && newLeaf && oldLeaf !== newLeaf) simpleMap.set(oldLeaf, newLeaf);
  }

  // 4. Members tied to a known owning Fabric API class.
  //    Only unambiguous owners are used: top-level Fabric API classes and
  //    sufficiently specific nested owners (generic names such as Context or
  //    Factory are skipped to avoid renaming unrelated user code).
  const memberMap = new Map();
  const memberCandidates = new Map(); // key -> Set of candidate new member names
  const addMemberCandidate = (key, val) => {
    if (!key || key === val) return;
    if (!memberCandidates.has(key)) memberCandidates.set(key, new Set());
    memberCandidates.get(key).add(val);
  };
  for (const rule of data.memberRenames ?? []) {
    if (!rule || typeof rule.class !== 'string') continue;
    const owner = rule.class;
    const nested = owner.includes('$');
    const ownerLeaf = owner.split(/[.$]/).pop();
    const finalOwner = resolveFqn(owner);
    const newOwnerLeaf = finalOwner.split(/[.$]/).pop();
    if (nested) {
      if (owner.split('$').length > 2) continue;
      if (!ownerLeaf || GENERIC_OWNER_LEAVES.has(ownerLeaf) || ownerLeaf.length < 8) continue;
    }
    const direct = new Map();
    for (const m of rule.members ?? []) {
      if (m && typeof m.old === 'string' && typeof m.new === 'string' && m.old !== m.new) {
        direct.set(m.old, m.new);
      }
    }
    if (direct.size === 0) continue;
    const resolveMember = (name) => {
      let cur = name;
      const seen = new Set();
      while (direct.has(cur) && !seen.has(cur)) {
        seen.add(cur);
        cur = direct.get(cur);
      }
      return cur;
    };
    // A qualified `Owner.member` is only rewritten when either the owner class
    // was itself renamed (Fabric API class rename) or the member is an
    // ALL_CAPS constant (e.g. ClientTickEvents.END_WORLD_TICK). Lowercase
    // method names on unchanged owners (getWorld, renderLayer, ...) are left
    // alone because a bare `Owner.method` match could hit unrelated classes.
    const ownerRenamed = finalOwner !== owner || ownerLeaf !== newOwnerLeaf;
    const ownerCandidates = new Set([ownerLeaf, newOwnerLeaf]);
    for (const oldMember of direct.keys()) {
      const newMember = resolveMember(oldMember);
      if (oldMember === newMember) continue;
      const isConstant = /^[A-Z][A-Z0-9_]*$/.test(oldMember);
      if (!ownerRenamed && !isConstant) continue;
      for (const cand of ownerCandidates) {
        if (!cand) continue;
        addMemberCandidate(`${cand}.${oldMember}`, `${cand}.${newMember}`);
      }
      if (!nested) addMemberCandidate(`${owner}.${oldMember}`, `${finalOwner}.${newMember}`);
    }
  }
  for (const [key, vals] of memberCandidates) {
    if (vals.size === 1) memberMap.set(key, [...vals][0]);
  }

  return { fqnMap, nestedMap, simpleMap, memberMap };
}

const RENAMES = buildRenameTables(RENAME_DATA);

/* ------------------------------------------------------------------ */
/* Manual-checklist detection tables                                   */
/* ------------------------------------------------------------------ */

/** Yarn-era vanilla simple names that need a manual Mojang-mapping pass. */
const YARN_ERA_NAMES = new Set([
  'MinecraftClient',
  'ItemGroup',
  'ItemStack',
  'Items',
  'Identifier',
  'ServerWorld',
  'Text',
  'KeyBinding',
  'InputUtil',
]);

/** Mojang-mapped (26.x) package prefixes; names under these are NOT Yarn-era. */
const MODERN_VANILLA_PREFIXES = [
  'net.minecraft.resources.',
  'net.minecraft.server.level.',
  'net.minecraft.world.item.',
  'net.minecraft.world.level.',
  'net.minecraft.world.entity.',
  'net.minecraft.network.chat.',
  'net.minecraft.core.',
];

/** Fabric API modules removed in 26.x (must be resolved manually). */
const REMOVED_FABRIC_MODULES = ['fabric-convention-tags-v1', 'fabric-loot-api-v2'];

/* ------------------------------------------------------------------ */
/* Text helpers                                                        */
/* ------------------------------------------------------------------ */

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineAt(text, index) {
  let line = 1;
  const stop = Math.min(index, text.length);
  for (let i = 0; i < stop; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function applyEdits(text, edits) {
  if (!edits || edits.length === 0) return text;
  const sorted = [...edits].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = [];
  let lastEnd = -1;
  for (const e of sorted) {
    if (e.start >= lastEnd) {
      kept.push(e);
      lastEnd = e.end;
    }
  }
  let out = text;
  for (let i = kept.length - 1; i >= 0; i--) {
    const e = kept[i];
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end);
  }
  return out;
}

/**
 * Replace comment text with spaces while keeping string literals intact.
 * Output has exactly the same length and newlines as the input.
 * Used for Gradle/properties files where quoted values matter.
 */
function maskComments(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    const nx = text[i + 1];
    if (ch === '/' && nx === '/') {
      let j = i;
      while (j < n && text[j] !== '\n') j++;
      out += ' '.repeat(j - i);
      i = j;
    } else if (ch === '/' && nx === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += text.slice(i, stop).replace(/[^\r\n]/g, ' ');
      i = stop;
    } else if (ch === '"' || ch === "'") {
      if (text.startsWith('"""', i)) {
        const end = text.indexOf('"""', i + 3);
        const stop = end === -1 ? n : end + 3;
        out += text.slice(i, stop);
        i = stop;
      } else {
        let j = i + 1;
        while (j < n) {
          if (text[j] === '\\') {
            j += 2;
            continue;
          }
          if (text[j] === ch) {
            j++;
            break;
          }
          if (text[j] === '\n') break;
          j++;
        }
        out += text.slice(i, j);
        i = j;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/**
 * Mask Java comments, string literals and char literals with spaces.
 * Output has exactly the same length and newlines as the input, so offsets
 * found on the masked text can be spliced into the original text.
 */
function maskJava(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  const blank = (s) => s.replace(/[^\r\n]/g, ' ');
  while (i < n) {
    const ch = text[i];
    const nx = text[i + 1];
    if (ch === '/' && nx === '/') {
      let j = i;
      while (j < n && text[j] !== '\n') j++;
      out += blank(text.slice(i, j));
      i = j;
    } else if (ch === '/' && nx === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      out += blank(text.slice(i, stop));
      i = stop;
    } else if (ch === '"' && text.startsWith('"""', i)) {
      const end = text.indexOf('"""', i + 3);
      const stop = end === -1 ? n : end + 3;
      out += blank(text.slice(i, stop));
      i = stop;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === '"') {
          j++;
          break;
        }
        if (text[j] === '\n') break;
        j++;
      }
      out += blank(text.slice(i, j));
      i = j;
    } else if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === "'") {
          j++;
          break;
        }
        if (text[j] === '\n') break;
        j++;
      }
      out += blank(text.slice(i, j));
      i = j;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/**
 * Run a regex over the comment-masked text and splice replacements into the
 * original text. `handler(match)` returns `{ replacement, description }` or null.
 */
function codeReplace(text, regex, handler) {
  const masked = maskComments(text);
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  const edits = [];
  let m;
  while ((m = re.exec(masked)) !== null) {
    if (m[0] === '') {
      re.lastIndex++;
      continue;
    }
    const res = handler(m, lineAt(text, m.index));
    if (res && typeof res.replacement === 'string' && res.replacement !== m[0]) {
      edits.push({
        start: m.index,
        end: m.index + m[0].length,
        replacement: res.replacement,
        description: res.description || '',
        line: lineAt(text, m.index),
      });
    }
  }
  if (edits.length === 0) return { text, changes: [] };
  const changes = edits.map((e) => ({ line: e.line, description: e.description }));
  return { text: applyEdits(text, edits), changes };
}

/**
 * Apply a rename map as one regex pass over Java code (comments/strings masked).
 * Keys are matched longest-first and only at identifier/qualified-name borders.
 */
function renamePhase(text, map) {
  if (!map || map.size === 0) return { text, matches: [] };
  const keys = [...map.keys()].sort((a, b) => b.length - a.length || a.localeCompare(b));
  const re = new RegExp(`(?<![\\w$.])(?:${keys.map(escapeRegExp).join('|')})(?![\\w$])`, 'g');
  const masked = maskJava(text);
  const edits = [];
  let m;
  while ((m = re.exec(masked)) !== null) {
    const oldText = m[0];
    const newText = map.get(oldText);
    if (newText === undefined || newText === oldText) continue;
    const line = lineAt(text, m.index);
    edits.push({
      start: m.index,
      end: m.index + oldText.length,
      replacement: newText,
      oldText,
      newText,
      line,
    });
  }
  if (edits.length === 0) return { text, matches: [] };
  return { text: applyEdits(text, edits), matches: edits };
}

/* ------------------------------------------------------------------ */
/* Yarn-era vanilla class renames (safe, import-bound)                 */
/* ------------------------------------------------------------------ */

/**
 * Collect simple-name -> fully-qualified-name bindings from Java imports.
 * Static imports bind a member, not a type, so they are ignored; comments and
 * string literals must already be masked by the caller.
 */
function collectJavaImports(maskedText) {
  const imports = new Map();
  const re = /^[ \t]*import[ \t]+(static[ \t]+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)[ \t]*;/gm;
  let m;
  while ((m = re.exec(maskedText)) !== null) {
    if (m[1]) continue;
    const fqn = m[2];
    imports.set(fqn.slice(fqn.lastIndexOf('.') + 1), fqn);
  }
  return imports;
}

/** Simple type names declared in this source (class/interface/enum/record). */
function collectDeclaredTypes(maskedText) {
  const names = new Set();
  const re = /\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/g;
  let m;
  while ((m = re.exec(maskedText)) !== null) names.add(m[1]);
  return names;
}

/**
 * Rewrite Yarn-era vanilla class names to their Mojang-mapped 26.x names.
 *
 * Fully-qualified names (including imports) are rewritten directly. Simple
 * names are only rewritten when this file imports the old class and the new
 * simple name is not already bound by another import or a local type; anything
 * ambiguous is reported in `manual` instead of guessed. Comments and strings
 * are masked, and member/constant renames stay manual (they need an owning
 * class proof that a class-name table cannot provide).
 */
function renameYarnVanilla(cur, rel, changes, manual) {
  const masked = maskJava(cur);
  const imports = collectJavaImports(masked);
  const declared = collectDeclaredTypes(masked);

  const fqnMap = new Map();
  const simpleMap = new Map();
  for (const [oldFqn, newFqn] of YARN_VANILLA_CLASS_RENAMES) {
    const oldSimple = oldFqn.slice(oldFqn.lastIndexOf('.') + 1);
    const newSimple = newFqn.slice(newFqn.lastIndexOf('.') + 1);
    const imported = imports.get(oldSimple) === oldFqn;
    const targetTaken = declared.has(newSimple)
      || [...imports].some(([simple, fqn]) => simple === newSimple && fqn !== oldFqn);
    if (imported && targetTaken) {
      manual.push({
        file: rel,
        reason: `Yarn-era vanilla class ${oldFqn} maps to ${newFqn}, but ${newSimple} is already bound in this file; rename it manually.`,
      });
      continue;
    }
    fqnMap.set(oldFqn, newFqn);
    if (imported && oldSimple !== newSimple) simpleMap.set(oldSimple, newSimple);
  }

  const fqnRes = renamePhase(cur, fqnMap);
  for (const match of fqnRes.matches) {
    changes.push({
      kind: 'java',
      line: match.line,
      description: `Rename ${match.oldText} -> ${match.newText} (Yarn-era vanilla class)`,
    });
  }
  let next = fqnRes.text;

  if (simpleMap.size > 0) {
    const simpleRes = renamePhase(next, simpleMap);
    for (const match of simpleRes.matches) {
      changes.push({
        kind: 'java',
        line: match.line,
        description: `Rename ${match.oldText} -> ${match.newText} (Yarn-era vanilla class)`,
      });
    }
    next = simpleRes.text;
  }

  return next;
}

/* ------------------------------------------------------------------ */
/* Rule 1: build.gradle(.kts)                                          */
/* ------------------------------------------------------------------ */

const MOD_CONFIG_RENAMES = {
  modImplementation: 'implementation',
  modCompileOnly: 'compileOnly',
  modLocalRuntime: 'localRuntime',
  modRuntimeOnly: 'runtimeOnly',
  modApi: 'api',
};

function transformBuildGradle(text, ctx) {
  const changes = [];
  let cur = text;

  // 1a. Loom plugin id (Groovy + Kotlin DSL).
  {
    const pluginRe = /\bid\s*\(?\s*(['"])(fabric-loom|net\.fabricmc\.fabric-loom-remap)\1/g;
    const res = codeReplace(cur, pluginRe, (m) => ({
      replacement: m[0].replace(m[2], 'net.fabricmc.fabric-loom'),
      description: `Loom plugin id '${m[2]}' -> 'net.fabricmc.fabric-loom'`,
    }));
    cur = res.text;
    changes.push(...res.changes);
  }

  // 1b. modImplementation/modCompileOnly/modApi/... dependency configurations.
  {
    const modRe = new RegExp(`\\b(${Object.keys(MOD_CONFIG_RENAMES).join('|')})\\b`, 'g');
    const res = codeReplace(cur, modRe, (m) => {
      const from = m[1];
      const to = MOD_CONFIG_RENAMES[from];
      return { replacement: to, description: `${from} -> ${to}` };
    });
    cur = res.text;
    changes.push(...res.changes);
  }

  // 1c. remapJar -> jar.
  {
    const res = codeReplace(cur, /\bremapJar\b/g, () => ({
      replacement: 'jar',
      description: 'remapJar -> jar',
    }));
    cur = res.text;
    changes.push(...res.changes);
  }

  // 1d. Java release 21 -> 25 (target's recommended Java).
  {
    const java = ctx.java;
    const releaseRe = /\boptions\.release\s*=\s*(\d+)\b/g;
    const res1 = codeReplace(cur, releaseRe, (m) => {
      if (Number(m[1]) === java) return null;
      return {
        replacement: m[0].replace(/\d+/, String(java)),
        description: `options.release ${m[1]} -> ${java}`,
      };
    });
    cur = res1.text;
    changes.push(...res1.changes);

    const versionRe = /\bJavaVersion\.VERSION_(\d+)\b/g;
    const res2 = codeReplace(cur, versionRe, (m) => {
      if (Number(m[1]) === java) return null;
      return {
        replacement: `JavaVersion.VERSION_${java}`,
        description: `JavaVersion.VERSION_${m[1]} -> VERSION_${java}`,
      };
    });
    cur = res2.text;
    changes.push(...res2.changes);
  }

  // 1e. Drop Yarn mappings lines (done last so earlier line numbers stay valid).
  {
    const lines = cur.split('\n');
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const hasCR = raw.endsWith('\r');
      const line = hasCR ? raw.slice(0, -1) : raw;
      const masked = maskComments(line);
      const isYarn = /^\s*mappings\s*\(?\s*(?:["'][^"']*yarn[^"']*["']|.*\byarn_mappings\b)/.test(masked);
      if (isYarn) {
        changes.push({ kind: 'build', line: i + 1, description: 'Removed Yarn mappings line' });
        continue;
      }
      out.push(raw);
    }
    cur = out.join('\n');
  }

  return { text: cur, changes };
}

/* ------------------------------------------------------------------ */
/* Rule 2: gradle.properties                                           */
/* ------------------------------------------------------------------ */

const PROP_MINECRAFT_KEYS = new Set(['minecraft_version', 'minecraftVersion', 'mc_version']);
const PROP_LOADER_KEYS = new Set(['loader_version', 'fabric_loader_version', 'fabricLoaderVersion']);
const PROP_FABRIC_KEYS = new Set(['fabric_version', 'fabric_api_version']);

function transformGradleProperties(text, ctx) {
  const lines = text.split('\n');
  const out = [];
  const changes = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const cr = raw.endsWith('\r') ? '\r' : '';
    const line = cr ? raw.slice(0, -1) : raw;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) {
      out.push(raw);
      continue;
    }
    const m = /^(\s*)([A-Za-z0-9_.-]+)(\s*[=:]\s*)(.*)$/.exec(line);
    if (!m) {
      out.push(raw);
      continue;
    }
    const [, indent, key, sep, rawVal] = m;
    const value = rawVal.trim();

    if (key === 'yarn_mappings') {
      changes.push({ kind: 'properties', line: i + 1, description: 'Removed yarn_mappings' });
      continue; // drop the line
    }

    let nextValue = null;
    if (PROP_MINECRAFT_KEYS.has(key)) {
      // Accept patch variants of the target (26.4.1 resolves to 26.4).
      if (resolveVersion(value)?.key !== ctx.targetKey) nextValue = ctx.targetKey;
    } else if (PROP_LOADER_KEYS.has(key)) {
      if (value !== ctx.loader) nextValue = ctx.loader;
    } else if (key === 'loom_version') {
      if (value !== ctx.loom) nextValue = ctx.loom;
    } else if (PROP_FABRIC_KEYS.has(key)) {
      if (value !== ctx.fabricApi) nextValue = ctx.fabricApi;
    }

    if (nextValue !== null && nextValue !== value) {
      changes.push({
        kind: 'properties',
        line: i + 1,
        description: `${key} ${value} -> ${nextValue}`,
      });
      out.push(`${indent}${key}${sep}${nextValue}${cr}`);
    } else {
      out.push(raw);
    }
  }
  return { text: out.join('\n'), changes };
}

/* ------------------------------------------------------------------ */
/* Rule 3: gradle-wrapper.properties                                   */
/* ------------------------------------------------------------------ */

function transformWrapper(text, ctx) {
  const lines = text.split('\n');
  const changes = [];
  const out = lines.map((raw, i) => {
    const cr = raw.endsWith('\r') ? '\r' : '';
    const line = cr ? raw.slice(0, -1) : raw;
    if (!/^\s*distributionUrl\s*=/.test(line)) return raw;
    const m = /gradle-([0-9][\w.-]*)-(?:bin|all)\.zip/.exec(line);
    if (!m || m[1] === ctx.gradle) return raw;
    changes.push({
      kind: 'wrapper',
      line: i + 1,
      description: `distributionUrl gradle-${m[1]} -> gradle-${ctx.gradle}`,
    });
    const next = line.slice(0, m.index) + `gradle-${ctx.gradle}-bin.zip` + line.slice(m.index + m[0].length);
    return `${next}${cr}`;
  });
  return { text: out.join('\n'), changes };
}

/* ------------------------------------------------------------------ */
/* Rule 4: fabric.mod.json                                             */
/* ------------------------------------------------------------------ */

/**
 * Find the substring range of the JSON object value of a top-level key.
 * Returns `{ start, end }` (end exclusive) or null.
 */
function findJsonObjectRange(text, key) {
  const keyRe = new RegExp(`"${escapeRegExp(key)}"\\s*:\\s*\\{`);
  const m = keyRe.exec(text);
  if (!m) return null;
  const start = m.index + m[0].length - 1;
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return { start, end: i + 1 };
    }
  }
  return null;
}

/** Replace a JSON key's scalar string value inside `block`, keeping all formatting. */
function replaceJsonStringValue(block, key, newValue) {
  const re = new RegExp(`("${escapeRegExp(key)}"\\s*:\\s*")((?:[^"\\\\]|\\\\.)*)(")`);
  const m = re.exec(block);
  if (!m || m[2] === newValue) return null;
  return {
    text: block.slice(0, m.index) + m[1] + newValue + m[3] + block.slice(m.index + m[0].length),
    index: m.index,
    oldValue: m[2],
  };
}

/** Remove a `"key": <scalar>` property (and its separating comma) from a JSON object block. */
function removeJsonProp(block, key) {
  const re = new RegExp(`("${escapeRegExp(key)}"\\s*:\\s*"(?:[^"\\\\]|\\\\.)*")\\s*(,)?`);
  const m = re.exec(block);
  if (!m) return null;
  const before = block.slice(0, m.index);
  const after = block.slice(m.index + m[0].length);
  // Remove the whole line when the property is alone on it.
  const lineStart = before.lastIndexOf('\n') + 1;
  const linePrefix = before.slice(lineStart);
  if (/^[ \t]*$/.test(linePrefix) && /^[ \t]*\r?\n/.test(after)) {
    const rest = after.replace(/^[ \t]*\r?\n/, '');
    return { text: before.slice(0, lineStart) + rest, index: m.index };
  }
  // Inline object: if we consumed a trailing comma, we're fine; otherwise remove the preceding comma.
  if (m[2]) return { text: before + after, index: m.index };
  return { text: before.replace(/,\s*$/, '') + after, index: m.index };
}

function transformModJson(rel, text, ctx) {
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return {
      text,
      changes: [],
      manual: [
        {
          file: rel,
          reason: `fabric.mod.json could not be parsed (${err && err.message ? err.message : 'invalid JSON'}); update dependencies manually.`,
        },
      ],
    };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { text, changes: [], manual: [] };
  }
  const deps = json.depends;
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) {
    return { text, changes: [], manual: [] };
  }

  const range = findJsonObjectRange(text, 'depends');
  if (!range) return { text, changes: [], manual: [] };

  const origBlock = text.slice(range.start, range.end);
  let block = origBlock;
  const changes = [];
  const originalLineFor = (key) => {
    const re = new RegExp(`"${escapeRegExp(key)}"\\s*:`);
    const m = re.exec(origBlock);
    return m ? lineAt(text, range.start + m.index) : undefined;
  };
  const push = (line, description) => {
    changes.push({ kind: 'mod-json', line, description });
  };

  // 4a. fabric -> fabric-api (keep the declared value, default "*").
  if (Object.prototype.hasOwnProperty.call(deps, 'fabric')) {
    const rawVal = deps.fabric;
    const keep = typeof rawVal === 'string' && rawVal.trim() !== '' ? rawVal : '*';
    if (Object.prototype.hasOwnProperty.call(deps, 'fabric-api')) {
      const removed = removeJsonProp(block, 'fabric');
      if (removed) {
        push(originalLineFor('fabric'), 'Removed depends.fabric (depends["fabric-api"] already present)');
        block = removed.text;
      }
    } else {
      const re = /("fabric")(\s*:\s*)"((?:[^"\\]|\\.)*)"/;
      const m = re.exec(block);
      if (m) {
        const replacement = `"fabric-api"${m[2]}"${keep}"`;
        push(originalLineFor('fabric'), `depends.fabric -> depends["fabric-api"] (${keep})`);
        block = block.slice(0, m.index) + replacement + block.slice(m.index + m[0].length);
      }
    }
  }

  // 4b. Scalar constraints: java, minecraft, fabricloader.
  const scalarRules = [
    ['java', `>=${ctx.java}`],
    ['minecraft', `~${ctx.targetKey}`],
    ['fabricloader', `>=${ctx.loader}`],
  ];
  for (const [key, want] of scalarRules) {
    const curVal = deps[key];
    if (typeof curVal !== 'string' || curVal === want) continue;
    const res = replaceJsonStringValue(block, key, want);
    if (res) {
      push(originalLineFor(key), `depends.${key} "${res.oldValue}" -> "${want}"`);
      block = res.text;
    }
  }

  if (changes.length === 0) return { text, changes: [], manual: [] };
  const nextText = text.slice(0, range.start) + block + text.slice(range.end);
  // Defensive: only accept edits that still parse as JSON.
  try {
    JSON.parse(nextText);
  } catch {
    return {
      text,
      changes: [],
      manual: [
        {
          file: rel,
          reason: 'fabric.mod.json dependency rewrite could not be applied safely; update dependencies manually.',
        },
      ],
    };
  }
  changes.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return { text: nextText, changes, manual: [] };
}

/* ------------------------------------------------------------------ */
/* Rule 5: *.mixins.json                                               */
/* ------------------------------------------------------------------ */

function transformMixinsJson(rel, text, ctx) {
  if (!ctx.atLeast261) return { text, changes: [], manual: [] };
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return {
      text,
      changes: [],
      manual: [
        {
          file: rel,
          reason: `Mixins config could not be parsed (${err && err.message ? err.message : 'invalid JSON'}); set compatibilityLevel manually.`,
        },
      ],
    };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return { text, changes: [], manual: [] };
  }
  const want = `JAVA_${ctx.java}`;
  if (typeof json.compatibilityLevel !== 'string' || json.compatibilityLevel === want) {
    return { text, changes: [], manual: [] };
  }
  const re = /("compatibilityLevel"\s*:\s*")([^"]*)(")/;
  const m = re.exec(text);
  if (!m) return { text, changes: [], manual: [] };
  const nextText = text.slice(0, m.index) + m[1] + want + m[3] + text.slice(m.index + m[0].length);
  try {
    JSON.parse(nextText);
  } catch {
    return {
      text,
      changes: [],
      manual: [
        {
          file: rel,
          reason: 'Mixins config compatibilityLevel rewrite could not be applied safely; set it manually.',
        },
      ],
    };
  }
  return {
    text: nextText,
    changes: [
      {
        kind: 'mixin',
        line: lineAt(text, m.index),
        description: `compatibilityLevel ${m[2]} -> ${want}`,
      },
    ],
    manual: [],
  };
}

/* ------------------------------------------------------------------ */
/* Rule 6: *.accesswidener                                             */
/* ------------------------------------------------------------------ */

function transformAccessWidener(text) {
  const lines = text.split('\n');
  if (lines.length === 0) return { text, changes: [] };
  const raw = lines[0];
  const cr = raw.endsWith('\r') ? '\r' : '';
  const line = cr ? raw.slice(0, -1) : raw;
  const m = /^(\uFEFF?\s*accessWidener\s+(v\d+)\s+)(named)(?=\s|$)/.exec(line);
  if (!m) return { text, changes: [] };
  const out = [...lines];
  out[0] = `${m[1]}official${line.slice(m[0].length)}${cr}`;
  return {
    text: out.join('\n'),
    changes: [
      {
        kind: 'access-widener',
        line: 1,
        description: `accessWidener ${m[2]} named -> official`,
      },
    ],
  };
}

/* ------------------------------------------------------------------ */
/* Rules 7 & 8: Java sources                                           */
/* ------------------------------------------------------------------ */

function isModernVanillaFqn(fqn) {
  return MODERN_VANILLA_PREFIXES.some((prefix) => fqn.startsWith(prefix));
}

function scanRemovedModules(rel, text) {
  const out = [];
  const seen = new Set();
  for (const id of REMOVED_FABRIC_MODULES) {
    let idx = 0;
    while ((idx = text.indexOf(id, idx)) !== -1) {
      const line = lineAt(text, idx);
      const key = `${line}|${id}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push({
          file: rel,
          line,
          reason: `Fabric API module '${id}' was removed; migrate to the 26.x equivalent manually.`,
        });
      }
      idx += id.length;
    }
  }
  return out;
}

function detectJavaManual(rel, text, ctx) {
  const masked = maskJava(text);
  const manual = [];
  const seen = new Set();
  // One manual entry per symbol per file (first occurrence), to keep the
  // checklist readable instead of repeating the same hint for every usage.
  const add = (line, name, reason) => {
    const key = name;
    if (seen.has(key)) return;
    seen.add(key);
    manual.push({ file: rel, line, reason });
  };

  // 8a. Yarn-era vanilla FQNs (e.g. net.minecraft.client.MinecraftClient).
  const modernNames = new Set();
  const fqnRe = /(?<![\w$.])(net\.minecraft(?:\.[a-z0-9_]+)*\.[A-Z][A-Za-z0-9_]*)(?![\w$])/g;
  let m;
  while ((m = fqnRe.exec(masked)) !== null) {
    const fqn = m[1];
    const simple = fqn.split('.').pop();
    if (isModernVanillaFqn(fqn)) {
      modernNames.add(simple);
      continue;
    }
    if (YARN_ERA_NAMES.has(simple)) {
      add(
        lineAt(text, m.index),
        simple,
        `${simple} (${fqn}) is a Yarn-era vanilla name; map it to the Mojang-mapped 26.x equivalent manually.`,
      );
    } else {
      modernNames.add(simple);
    }
  }

  // 8b. Yarn-era vanilla simple names used without an import/FQN.
  const tokenRe = new RegExp(
    `\\b(${[...YARN_ERA_NAMES].sort((a, b) => b.length - a.length).join('|')})\\b`,
    'g',
  );
  while ((m = tokenRe.exec(masked)) !== null) {
    const name = m[1];
    if (modernNames.has(name)) continue;
    add(
      lineAt(text, m.index),
      name,
      `${name} is a Yarn-era vanilla name; map it to the Mojang-mapped 26.x equivalent manually.`,
    );
  }

  // 8c. world.getRegistryKey().
  const regRe = /\bgetRegistryKey\s*\(/g;
  while ((m = regRe.exec(masked)) !== null) {
    add(
      lineAt(text, m.index),
      'world.getRegistryKey()',
      'world.getRegistryKey() is Yarn-era vanilla; use the Mojang-mapped level dimension accessor (level.dimension()) manually.',
    );
  }

  // 8d. Raw OpenGL only matters for target >= 26.2 (Blaze3D).
  if (ctx.blaze3d) {
    const glFqnRe = /\borg\.lwjgl\.opengl(?:\.[A-Za-z0-9_$]+)*/g;
    while ((m = glFqnRe.exec(masked)) !== null) {
      const matched = m[0];
      const simple = matched.split('.').pop() || 'GL';
      add(
        lineAt(text, m.index),
        simple,
        `Raw OpenGL (${matched}) must be migrated to Blaze3D for target ${ctx.targetKey} (26.2+).`,
      );
    }
    const glTokenRe = /\bGL\d+\b/g;
    while ((m = glTokenRe.exec(masked)) !== null) {
      add(
        lineAt(text, m.index),
        m[0],
        `Raw OpenGL (${m[0]}) must be migrated to Blaze3D for target ${ctx.targetKey} (26.2+).`,
      );
    }
  }

  // 8e. Removed Fabric API classes/modules.
  const hudRe = /\bHudRenderCallback\b/g;
  while ((m = hudRe.exec(masked)) !== null) {
    add(
      lineAt(text, m.index),
      'HudRenderCallback',
      'HudRenderCallback was removed from Fabric API 26.x; migrate to the supported HUD rendering API manually.',
    );
  }
  manual.push(...scanRemovedModules(rel, text));

  // Manual entries per file are easier to read sorted by line.
  manual.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || String(a.reason).localeCompare(String(b.reason)));
  return manual;
}

function transformJava(rel, text, ctx) {
  let cur = text;
  const changes = [];
  const manual = [];
  cur = renameYarnVanilla(cur, rel, changes, manual);
  const phases = [RENAMES.fqnMap, RENAMES.nestedMap, RENAMES.simpleMap, RENAMES.memberMap];
  for (const map of phases) {
    const res = renamePhase(cur, map);
    if (res.matches.length === 0) continue;
    for (const m of res.matches) {
      changes.push({
        kind: 'java',
        line: m.line,
        description: `Rename ${m.oldText} -> ${m.newText}`,
      });
    }
    cur = res.text;
  }
  manual.push(...detectJavaManual(rel, cur, ctx));
  manual.sort((a, b) => (a.line ?? 0) - (b.line ?? 0) || String(a.reason).localeCompare(String(b.reason)));
  return { text: cur, changes, manual };
}

/* ------------------------------------------------------------------ */
/* Filesystem helpers                                                  */
/* ------------------------------------------------------------------ */

function relPath(root, abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

/**
 * Atomic write: temp file in the same directory + rename. On Windows a rename
 * over an existing file can fail (EPERM/EEXIST); fall back to unlink + rename.
 */
function writeAtomic(file, content) {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const tmp = path.join(
    dir,
    `.${base}.portloop-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    try {
      fs.renameSync(tmp, file);
    } catch (renameErr) {
      try {
        fs.unlinkSync(file);
      } catch {
        // target may not exist
      }
      fs.renameSync(tmp, file);
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // best effort cleanup
    }
    throw err;
  }
}

function dedupeManual(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    if (!item || typeof item.reason !== 'string' || item.reason.trim() === '') continue;
    const key = `${item.file ?? ''}|${item.line ?? ''}|${item.reason}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const clean = { file: item.file };
    if (item.line !== undefined && item.line !== null) clean.line = item.line;
    clean.reason = item.reason;
    out.push(clean);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

/**
 * @param {string} root project directory
 * @param {{ target?: string, dryRun?: boolean, write?: boolean }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   root: string,
 *   target: string,
 *   changes: Array<{file:string, kind:string, description:string, applied:boolean, line?:number}>,
 *   filesChanged: string[],
 *   manual: Array<{file:string, line?:number, reason:string}>,
 *   error?: string,
 * }>}
 */
export async function migrateProject(root, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const requestedTarget = opts.target ?? LATEST_TARGET;
  const dryRun = opts.dryRun === true;
  const write = opts.write !== false;
  const rootAbs = path.resolve(String(root ?? '.'));

  const resolved = resolveVersion(requestedTarget);
  if (!resolved) {
    return {
      ok: false,
      root: rootAbs,
      target: String(requestedTarget),
      changes: [],
      filesChanged: [],
      manual: [],
      error: `Unknown target version: '${requestedTarget}'. Known targets: ${VERSION_ORDER.join(', ')}.`,
    };
  }
  const targetKey = resolved.key;

  const ctx = {
    targetKey,
    java: recommendedJava(targetKey),
    loom: recommendedLoom(targetKey),
    gradle: recommendedGradle(targetKey),
    loader: recommendedLoader(targetKey),
    fabricApi: recommendedFabricApi(targetKey),
    atLeast261: isAtLeast(targetKey, '26.1'),
    blaze3d: requiresBlaze3d(targetKey),
  };

  let project;
  try {
    project = loadProject(rootAbs);
  } catch (err) {
    return {
      ok: false,
      root: rootAbs,
      target: targetKey,
      changes: [],
      filesChanged: [],
      manual: [],
      error: err && err.message ? err.message : String(err),
    };
  }

  const shouldWrite = write && !dryRun;
  const files = [...project.files].sort((a, b) => a.localeCompare(b));
  /** @type {Array<{abs:string, rel:string, newText:string, changes:any[]}>} */
  const plans = [];
  const manualItems = [];

  try {
    for (const abs of files) {
      const rel = relPath(rootAbs, abs);
      const base = path.basename(abs);
      const text = tryReadText(abs);
      if (text === null) continue;

      let result = null;
      let fileKind = null;
      if (base === 'build.gradle' || base === 'build.gradle.kts') {
        fileKind = 'build';
        result = transformBuildGradle(text, ctx);
        result.manual = scanRemovedModules(rel, text);
      } else if (base === 'gradle.properties') {
        fileKind = 'properties';
        result = transformGradleProperties(text, ctx);
        result.manual = scanRemovedModules(rel, text);
      } else if (base === 'gradle-wrapper.properties') {
        fileKind = 'wrapper';
        result = transformWrapper(text, ctx);
        result.manual = [];
      } else if (base === 'fabric.mod.json') {
        fileKind = 'mod-json';
        result = transformModJson(rel, text, ctx);
        result.manual = [...(result.manual ?? []), ...scanRemovedModules(rel, text)];
      } else if (/\.mixins\.json$/.test(base) || /^mixins\..*\.json$/.test(base)) {
        fileKind = 'mixin';
        result = transformMixinsJson(rel, text, ctx);
        result.manual = [...(result.manual ?? []), ...scanRemovedModules(rel, text)];
      } else if (base.endsWith('.accesswidener')) {
        fileKind = 'access-widener';
        result = transformAccessWidener(text, ctx);
        result.manual = [];
      } else if (base.endsWith('.java')) {
        fileKind = 'java';
        result = transformJava(rel, text, ctx);
      } else {
        continue;
      }
      if (!result) continue;

      for (const m of result.manual ?? []) {
        manualItems.push({
          file: m.file ?? rel,
          ...(m.line !== undefined && m.line !== null ? { line: m.line } : {}),
          reason: m.reason,
        });
      }

      const changes = (result.changes ?? []).map((c) => {
        const change = {
          file: rel,
          kind: c.kind ?? fileKind,
          description: c.description ?? '',
          applied: false,
        };
        if (c.line !== undefined && c.line !== null) change.line = c.line;
        return change;
      });
      // Stable, line-ordered output within each file.
      changes.sort((a, b) => (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER));

      if (result.text !== text && changes.length > 0) {
        plans.push({ abs, rel, newText: result.text, changes });
      }
    }
  } catch (err) {
    return {
      ok: false,
      root: rootAbs,
      target: targetKey,
      changes: [],
      filesChanged: [],
      manual: dedupeManual(manualItems),
      error: err && err.message ? err.message : String(err),
    };
  }

  const changes = plans.flatMap((p) => p.changes);
  const filesChanged = [];

  if (shouldWrite) {
    for (const plan of plans) {
      try {
        writeAtomic(plan.abs, plan.newText);
      } catch (err) {
        return {
          ok: false,
          root: rootAbs,
          target: targetKey,
          changes,
          filesChanged,
          manual: dedupeManual(manualItems),
          error: `Failed to write ${plan.rel}: ${err && err.message ? err.message : String(err)}`,
        };
      }
      for (const c of plan.changes) c.applied = true;
      filesChanged.push(plan.rel);
    }
  }

  return {
    ok: true,
    root: rootAbs,
    target: targetKey,
    changes,
    filesChanged,
    manual: dedupeManual(manualItems),
  };
}
