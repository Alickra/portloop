/**
 * PortLoop project scanner — read-only compatibility audit for Fabric mods
 * crossing the 1.21.x (Yarn / obfuscated Loom) -> 26.x (Mojang mappings /
 * unobfuscated Loom) boundary.
 *
 * Contract: docs/ARCH.md ("scan.js (Agent B)").
 *
 * Stable issue IDs (append-only — never renumber or reuse):
 *
 * | ID    | Check                                                                    | Severity     | Category       |
 * |-------|--------------------------------------------------------------------------|--------------|----------------|
 * | PL001 | Legacy Loom plugin id (`fabric-loom` / `net.fabricmc.fabric-loom-remap`) | error        | build          |
 * | PL002 | Yarn mappings configured (yarn_mappings / net.fabricmc:yarn)             | error        | mappings       |
 * | PL003 | Java release in build.gradle below recommended (21 vs 25)                | error        | java           |
 * | PL004 | Gradle wrapper below recommended version                                 | warn         | build          |
 * | PL005 | Fabric Loader below recommended version                                  | warn         | build          |
 * | PL006 | Legacy `mod*` dependency configuration (modImplementation, ...)          | error        | build          |
 * | PL007 | Legacy `remapJar` task                                                   | error        | build          |
 * | PL008 | Missing fabric-api dependency in build.gradle                            | error / warn | fabric-api     |
 * | PL009 | Legacy `fabric` mod id dependency in fabric.mod.json                     | error        | mod-json       |
 * | PL010 | Old Fabric API class (classRenames dataset)                              | error        | fabric-api     |
 * | PL011 | Old Fabric API member/constant (memberRenames dataset)                   | error        | fabric-api     |
 * | PL012 | Mixin compatibilityLevel below recommended (JAVA_21 vs JAVA_25)          | error        | mixin          |
 * | PL013 | Access widener uses the Yarn `named` namespace                            | error        | access-widener |
 * | PL014 | Raw OpenGL usage when target >= 26.2 (must use Blaze3D)                  | error        | render         |
 * | PL015 | Outdated `minecraft` dependency constraint in fabric.mod.json            | error        | mod-json       |
 * | PL016 | `fabricloader` constraint below recommended                              | warn         | mod-json       |
 * | PL017 | Yarn-era vanilla import / class name (MinecraftClient, ItemGroup, ...)   | error        | mappings       |
 * | PL018 | Loom version below recommended                                           | warn         | build          |
 * | PL019 | `java` dependency constraint below recommended in fabric.mod.json        | warn         | java           |
 * | PL020 | fabric.mod.json missing or invalid                                       | warn / error | mod-json       |
 * | PL021 | Directory does not look like a Fabric mod project                        | error        | unknown        |
 * | PL022 | No usable Gradle wrapper found                                           | info         | build          |
 *
 * The scan is strictly read-only: it only ever reads files below `root`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  loadProject,
  tryReadText,
  parseProperties,
  isFabricModProject,
} from './project.js';
import {
  compareVersions,
  resolveVersion,
  requiresMojangMappings,
  requiresBlaze3d,
  recommendedGradle,
  recommendedLoader,
  recommendedLoom,
  recommendedFabricApi,
  recommendedJava,
} from './versions.js';

/* -------------------------------------------------------------------------- *
 * Small helpers
 * -------------------------------------------------------------------------- */

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** POSIX-style path relative to the project root. */
function relPath(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

/**
 * Strip `//` and `/* ... *\/` comments while preserving line count so line
 * numbers stay accurate. Handles string and char literals well enough for
 * build scripts and Java sources.
 * @param {string} text
 * @returns {string[]}
 */
function stripComments(text) {
  const out = [];
  let inBlock = false;
  for (const raw of String(text).split(/\r?\n/)) {
    let code = '';
    let quote = null;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      const next = raw[i + 1];
      if (inBlock) {
        if (ch === '*' && next === '/') {
          inBlock = false;
          i++;
        }
        continue;
      }
      if (quote) {
        code += ch;
        if (ch === '\\' && i + 1 < raw.length) {
          code += raw[++i];
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        inBlock = true;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        code += ch;
        continue;
      }
      code += ch;
    }
    out.push(code);
  }
  return out;
}

/** 1-based line number of the first line matching `regex`, or undefined. */
function findLine(text, regex) {
  if (text === null || text === undefined) return undefined;
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (regex.test(lines[i])) return i + 1;
  }
  return undefined;
}

/** 1-based line of a `key=value` / `key: value` property. */
function findPropertyLine(text, keys) {
  if (!text) return undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
    for (const key of keys) {
      if (!key) continue;
      if (new RegExp(`^${escapeRegExp(key)}\\s*[=:]`).test(trimmed)) return i + 1;
    }
  }
  return undefined;
}

/** 1-based line of the first JSON object key occurrence (`"key":`). */
function findJsonKeyLine(text, key) {
  if (!text) return undefined;
  const re = new RegExp(`"${escapeRegExp(key)}"\\s*:`);
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (re.test(lines[i])) return i + 1;
  }
  return undefined;
}

/**
 * Resolve `file:key` sources reported by project.js (e.g.
 * `gradle.properties:loader_version`, `build.gradle:plugins`) to a relative
 * file and line number.
 */
function locateSource(root, source, fallbackKey = '') {
  if (!source) return {};
  const idx = source.indexOf(':');
  const filePart = (idx >= 0 ? source.slice(0, idx) : source).split(path.sep).join('/');
  const key = idx >= 0 ? source.slice(idx + 1) : '';
  const abs = path.join(root, ...filePart.split('/'));
  const text = tryReadText(abs);
  if (text === null) return {}; // synthetic sources such as `inferred:...`
  let line;
  if (text) {
    if (filePart.endsWith('gradle.properties')) {
      line = findPropertyLine(text, [key || fallbackKey].filter(Boolean));
    } else if (key === 'plugins') {
      line = findLine(text, /fabric-loom/);
    } else if (key === 'fabric-loader') {
      line = findLine(text, /net\.fabricmc:fabric-loader:/);
    } else if (key === 'yarn') {
      line = findLine(text, /net\.fabricmc:yarn:/);
    } else if (key === 'com.mojang:minecraft') {
      line = findLine(text, /com\.mojang:minecraft:/);
    } else if (key === 'minecraft_version') {
      line = findLine(text, /minecraft_version\s*=/);
    }
  }
  return line ? { file: filePart, line } : { file: filePart };
}

/* -------------------------------------------------------------------------- *
 * Fabric dependency constraint parsing (Fabric uses a SemVer predicate subset)
 * -------------------------------------------------------------------------- */

/** Strip operator whitespace so ">= 26.4" tokenises like ">=26.4". */
function normalizeConstraint(raw) {
  return String(raw).trim().replace(/(>=|<=|>|<|=|~|\^)\s+/g, '$1');
}

/**
 * Does a concrete version satisfy a Fabric dependency constraint?
 * Supports `*`, `~`, `^`, `>=`, `>`, `<=`, `<`, `=`, bare versions, `26.4.x`
 * wildcards and `||` alternatives.
 * @param {string} version
 * @param {string|string[]} constraint
 */
function satisfiesConstraint(version, constraint) {
  if (Array.isArray(constraint)) return constraint.some((c) => satisfiesConstraint(version, c));
  if (constraint === null || constraint === undefined) return false;
  const raw = String(constraint).trim();
  if (!raw || raw === '*' || raw === 'x' || raw === 'X') return true;
  const groups = normalizeConstraint(raw).split(/\s*\|\|\s*/);
  for (const group of groups) {
    const tokens = group.split(/[\s,]+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((token) => satisfiesToken(version, token))) return true;
  }
  return false;
}

function satisfiesToken(version, token) {
  const m = /^(>=|<=|>|<|=|~|\^)?\s*v?([0-9]+(?:\.[0-9]+)*(?:\.[xX*])?)$/.exec(token.trim());
  if (!m) return true; // Unknown token: do not reject something we do not understand.
  const op = m[1] ?? '';
  const raw = m[2];
  if (/[xX*]/.test(raw)) {
    const nums = raw.split('.').filter((p) => /^\d+$/.test(p)).map((p) => parseInt(p, 10));
    if (nums.length === 0) return true;
    if (op === '' || op === '=' || op === '~' || op === '^') {
      const vp = String(version).split('.').map((p) => parseInt(p, 10) || 0);
      return nums.every((n, idx) => (vp[idx] ?? 0) === n);
    }
  }
  const base = raw.replace(/[xX*]/g, '0');
  const cmp = compareVersions(version, base);
  switch (op) {
    case '':
    case '=':
      return cmp === 0 || String(version).startsWith(`${base}.`);
    case '>':
      return cmp > 0;
    case '>=':
      return cmp >= 0;
    case '<':
      return cmp < 0;
    case '<=':
      return cmp <= 0;
    case '~': {
      const parts = base.split('.').map((p) => parseInt(p, 10));
      const upper = parts.length === 1 ? [parts[0] + 1] : [parts[0], parts[1] + 1];
      return cmp >= 0 && compareVersions(version, upper.join('.')) < 0;
    }
    case '^': {
      const parts = base.split('.').map((p) => parseInt(p, 10));
      let upper;
      if (parts[0] > 0) upper = [parts[0] + 1];
      else if ((parts[1] ?? 0) > 0) upper = [0, parts[1] + 1];
      else upper = [0, 0, (parts[2] ?? 0) + 1];
      return cmp >= 0 && compareVersions(version, upper.join('.')) < 0;
    }
    default:
      return true;
  }
}

/**
 * Does a `minecraft` dependency constraint accept `target`? In addition to
 * strict SemVer satisfaction, patch pins of the same minor family are accepted
 * (e.g. `26.4.1` or `~26.4.1` when migrating to 26.4, whose fixture build is
 * 26.4.1). Upper-bound tokens (`<26.4`, `<=26.4`) never count as accepting.
 * @param {string|string[]} constraint
 * @param {string} target
 */
function constraintAcceptsTarget(constraint, target) {
  if (satisfiesConstraint(target, constraint)) return true;
  const targetBase = resolveVersion(target)?.key ?? String(target);
  const list = Array.isArray(constraint) ? constraint : [constraint];
  for (const entry of list) {
    if (entry === null || entry === undefined) continue;
    for (const token of normalizeConstraint(entry).split(/\|\||[\s,]+/).map((t) => t.trim()).filter(Boolean)) {
      const m = /^(>=|>|=|~|\^)?v?(\d+\.\d+(?:\.\d+)?)(?:\.[xX*])?$/.exec(token);
      if (!m) continue;
      const family = m[2].split('.').slice(0, 2).join('.');
      if (family !== targetBase) continue;
      if (compareVersions(m[2], targetBase) >= 0) return true;
    }
  }
  return false;
}

/**
 * Lowest version mentioned as a lower bound in a constraint (first `||`
 * group). Returns null for `*` / unconstrained / unparseable input.
 */
function minRequiredVersion(constraint) {
  if (Array.isArray(constraint)) {
    let min = null;
    for (const c of constraint) {
      const v = minRequiredVersion(c);
      if (v && (min === null || compareVersions(v, min) < 0)) min = v;
    }
    return min;
  }
  if (constraint === null || constraint === undefined) return null;
  const raw = String(constraint).trim();
  if (!raw || raw === '*' || raw === 'x' || raw === 'X') return null;
  const firstGroup = normalizeConstraint(raw).split(/\s*\|\|\s*/)[0] ?? '';
  const tokens = firstGroup.split(/[\s,]+/).filter(Boolean);
  let min = null;
  for (const token of tokens) {
    const m = /^(>=|>|=|~|\^)?v?(\d+(?:\.\d+)*(?:\.[xX*])?)$/.exec(token);
    if (!m) continue;
    const base = m[2].replace(/[xX*]/g, '0');
    if (min === null || compareVersions(base, min) < 0) min = base;
  }
  return min;
}

/* -------------------------------------------------------------------------- *
 * Fabric API 26.1 renames dataset (src/data/fabric-api-26.1-renames.json)
 * -------------------------------------------------------------------------- */

function buildRenameIndex() {
  let data = { classRenames: [], memberRenames: [] };
  try {
    const dataUrl = new URL('../data/fabric-api-26.1-renames.json', import.meta.url);
    data = JSON.parse(fs.readFileSync(dataUrl, 'utf8'));
  } catch {
    // Dataset unavailable: rename-based detectors simply do not fire.
  }

  const rawEntries = (Array.isArray(data.classRenames) ? data.classRenames : []).filter(
    (entry) =>
      entry &&
      typeof entry.old === 'string' &&
      typeof entry.new === 'string' &&
      entry.old.startsWith('net.fabricmc.') &&
      entry.new.startsWith('net.fabricmc.'),
  );
  // `net.fabricmc.fabric.api.recipe.v1.FabricRecipeManager` is both an old
  // name (-> FabricRecipeAccess) and the new name of FabricServerRecipeManager,
  // so an old FQN that is also a new FQN must not be treated as stale.
  const newFqns = new Set(rawEntries.map((entry) => entry.new.replace(/\$/g, '.')));

  const classMap = new Map(); // raw (`$`) and dotted nested FQN -> record
  const allClasses = [];
  for (const entry of rawEntries) {
    const oldFqn = entry.old.replace(/\$/g, '.');
    const newFqn = entry.new.replace(/\$/g, '.');
    if (newFqns.has(oldFqn)) continue;
    const oldSimple = entry.old.slice(Math.max(entry.old.lastIndexOf('.'), entry.old.lastIndexOf('$')) + 1);
    const newSimple = entry.new.slice(Math.max(entry.new.lastIndexOf('.'), entry.new.lastIndexOf('$')) + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(oldSimple) || oldSimple === 'package-info') continue;
    const record = { oldRaw: entry.old, newRaw: entry.new, oldFqn, newFqn, oldSimple, newSimple };
    classMap.set(entry.old, record);
    if (!classMap.has(oldFqn)) classMap.set(oldFqn, record);
    allClasses.push(record);
  }

  const memberMap = new Map(); // owner FQN (raw `$` and dotted) -> Map(oldMember -> newMember)
  const ownerSimpleIndex = new Map(); // top-level old owner simple name -> [owner FQN]
  for (const group of Array.isArray(data.memberRenames) ? data.memberRenames : []) {
    if (!group || typeof group.class !== 'string' || !Array.isArray(group.members)) continue;
    const members = new Map();
    for (const m of group.members) {
      if (m && typeof m.old === 'string' && typeof m.new === 'string' && m.old !== m.new) {
        members.set(m.old, m.new);
      }
    }
    if (members.size === 0) continue;
    memberMap.set(group.class, members);
    const dotted = group.class.replace(/\$/g, '.');
    if (dotted !== group.class && !memberMap.has(dotted)) memberMap.set(dotted, members);
    if (group.class.includes('$')) continue; // nested owners resolve via outer import + inner name
    const simple = group.class.slice(group.class.lastIndexOf('.') + 1);
    if (!/^[A-Z][A-Za-z0-9_]*$/.test(simple)) continue;
    const list = ownerSimpleIndex.get(simple) ?? [];
    if (!list.includes(group.class)) list.push(group.class);
    ownerSimpleIndex.set(simple, list);
  }

  return { classMap, allClasses, memberMap, ownerSimpleIndex };
}

const RENAMES = buildRenameIndex();

function lookupMemberRename(ownerFqn, member) {
  if (!ownerFqn) return null;
  const map =
    RENAMES.memberMap.get(ownerFqn) ?? RENAMES.memberMap.get(ownerFqn.replace(/\$/g, '.'));
  if (!map) return null;
  const renamed = map.get(member);
  return renamed && renamed !== member ? renamed : null;
}

function resolveOwnerFqn(qualifier, imports, filePackage) {
  if (imports.has(qualifier)) return imports.get(qualifier);
  const candidates = RENAMES.ownerSimpleIndex.get(qualifier);
  if (candidates && filePackage) {
    for (const ownerFqn of candidates) {
      if (ownerFqn.slice(0, ownerFqn.lastIndexOf('.')) === filePackage) return ownerFqn;
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- *
 * Yarn-era vanilla names (Mojang mappings replacements)
 * -------------------------------------------------------------------------- */

// Exact old Yarn package paths only — never common words. The modern fixture
// imports `net.minecraft.resources.Identifier` and `net.minecraft.server.level.ServerLevel`,
// neither of which matches anything here.
const YARN_VANILLA_RENAMES = [
  ['net.minecraft.client.MinecraftClient', 'net.minecraft.client.Minecraft'],
  ['net.minecraft.client.option.KeyBinding', 'net.minecraft.client.KeyMapping'],
  ['net.minecraft.client.util.InputUtil', 'com.mojang.blaze3d.platform.InputConstants'],
  ['net.minecraft.client.util.math.MatrixStack', 'com.mojang.blaze3d.vertex.PoseStack'],
  ['net.minecraft.client.render.VertexConsumerProvider', 'net.minecraft.client.renderer.MultiBufferSource'],
  ['net.minecraft.client.gui.screen.Screen', 'net.minecraft.client.gui.screens.Screen'],
  ['net.minecraft.client.world.ClientWorld', 'net.minecraft.client.multiplayer.ClientLevel'],
  ['net.minecraft.client.network.ClientPlayerEntity', 'net.minecraft.client.player.LocalPlayer'],
  ['net.minecraft.item.ItemGroup', 'net.minecraft.world.item.CreativeModeTab'],
  ['net.minecraft.item.ItemStack', 'net.minecraft.world.item.ItemStack'],
  ['net.minecraft.item.Items', 'net.minecraft.world.item.Items'],
  ['net.minecraft.item.Item', 'net.minecraft.world.item.Item'],
  ['net.minecraft.server.world.ServerWorld', 'net.minecraft.server.level.ServerLevel'],
  ['net.minecraft.server.network.ServerPlayerEntity', 'net.minecraft.server.level.ServerPlayer'],
  ['net.minecraft.util.Identifier', 'net.minecraft.resources.Identifier'],
  ['net.minecraft.util.Hand', 'net.minecraft.world.InteractionHand'],
  ['net.minecraft.util.Formatting', 'net.minecraft.ChatFormatting'],
  ['net.minecraft.util.math.BlockPos', 'net.minecraft.core.BlockPos'],
  ['net.minecraft.util.math.MathHelper', 'net.minecraft.util.Mth'],
  ['net.minecraft.util.math.Vec3d', 'net.minecraft.world.phys.Vec3'],
  ['net.minecraft.text.Text', 'net.minecraft.network.chat.Component'],
  ['net.minecraft.text.MutableText', 'net.minecraft.network.chat.MutableComponent'],
  ['net.minecraft.entity.Entity', 'net.minecraft.world.entity.Entity'],
  ['net.minecraft.entity.LivingEntity', 'net.minecraft.world.entity.LivingEntity'],
  ['net.minecraft.entity.player.PlayerEntity', 'net.minecraft.world.entity.player.Player'],
  ['net.minecraft.block.Block', 'net.minecraft.world.level.block.Block'],
  ['net.minecraft.block.entity.BlockEntity', 'net.minecraft.world.level.block.entity.BlockEntity'],
  ['net.minecraft.world.World', 'net.minecraft.world.level.Level'],
  ['net.minecraft.registry.Registries', 'net.minecraft.core.registries.BuiltInRegistries'],
  ['net.minecraft.registry.Registry', 'net.minecraft.core.Registry'],
  ['net.minecraft.util.registry.Registry', 'net.minecraft.core.Registry'],
  ['net.minecraft.sound.SoundEvent', 'net.minecraft.sounds.SoundEvent'],
].map(([oldFqn, newFqn]) => ({
  oldFqn,
  newFqn,
  pattern: new RegExp(`${escapeRegExp(oldFqn)}(?![A-Za-z0-9_$])`),
}));

const YARN_VANILLA_MAP = new Map(YARN_VANILLA_RENAMES.map((entry) => [entry.oldFqn, entry.newFqn]));

/* -------------------------------------------------------------------------- *
 * Build script constants
 * -------------------------------------------------------------------------- */

const CONFIG_REPLACEMENTS = {
  modImplementation: 'implementation',
  modCompileOnly: 'compileOnly',
  modCompile: 'compileOnly',
  modApi: 'api',
  modLocalRuntime: 'localRuntime',
  modRuntimeOnly: 'runtimeOnly',
  modRuntime: 'runtimeOnly',
};

const MOD_CONFIG_RE =
  /\b(modImplementation|modCompileOnly|modCompile|modApi|modLocalRuntime|modRuntimeOnly|modRuntime)\b/g;
const LEGACY_LOOM_RE =
  /\bid\s*\(?\s*['"](fabric-loom|net\.fabricmc\.fabric-loom-remap)['"]|\bapply\s+plugin\s*:\s*['"](fabric-loom|net\.fabricmc\.fabric-loom-remap)['"]/;
const YARN_BUILD_RE = /net\.fabricmc:yarn:|^\s*mappings\s+project\.yarn_mappings\b/;
const REMAP_JAR_RE = /\bremapJar\b/;
const RAW_GL_RE = /\bGL\d{1,2}\b|\borg\.lwjgl\.opengl\b/;

/* -------------------------------------------------------------------------- *
 * Java source scanning
 * -------------------------------------------------------------------------- */

function scanJavaFile(absFile, fileRel, ctx) {
  const { target, mojmap, blaze3d, issues } = ctx;
  const text = tryReadText(absFile);
  if (text === null) return;
  const codeLines = stripComments(text);

  let filePackage = '';
  for (const line of codeLines) {
    const pm = /^\s*package\s+([A-Za-z0-9_.]+)\s*;/.exec(line);
    if (pm) {
      filePackage = pm[1];
      break;
    }
  }

  const imports = new Map(); // local simple name -> FQN
  const oldImports = new Map(); // old simple name -> class rename record
  const staticMemberImports = [];

  const newOwnerName = (ownerFqn, ownerDisplay) => {
    const cls =
      RENAMES.classMap.get(ownerFqn) ?? RENAMES.classMap.get(ownerFqn.replace(/\$/g, '.'));
    if (!cls) return ownerDisplay;
    if (ownerDisplay.includes('.')) {
      return `${ownerDisplay.slice(0, ownerDisplay.lastIndexOf('.') + 1)}${cls.newSimple}`;
    }
    return cls.newSimple;
  };

  const pushMember = (lineNo, ownerDisplay, ownerFqn, oldMember, newMember) => {
    const newOwner = newOwnerName(ownerFqn, ownerDisplay);
    issues.push({
      id: 'PL011',
      severity: 'error',
      category: 'fabric-api',
      message: `Fabric API member ${ownerDisplay}.${oldMember} was renamed in Fabric API 26.1 to ${newOwner}.${newMember}.`,
      file: fileRel,
      line: lineNo,
      suggestion: `Use ${newOwner}.${newMember} instead of ${ownerDisplay}.${oldMember}.`,
    });
  };

  const pushOldClass = (lineNo, cls, kind) => {
    if (kind === 'import') {
      issues.push({
        id: 'PL010',
        severity: 'error',
        category: 'fabric-api',
        message: `Fabric API class ${cls.oldSimple} (${cls.oldFqn}) was renamed in Fabric API 26.1 to ${cls.newSimple} (${cls.newFqn}).`,
        file: fileRel,
        line: lineNo,
        suggestion: `Import ${cls.newFqn} instead of ${cls.oldFqn}.`,
      });
    } else if (kind === 'simple') {
      issues.push({
        id: 'PL010',
        severity: 'error',
        category: 'fabric-api',
        message: `Fabric API class ${cls.oldSimple} was renamed in Fabric API 26.1 to ${cls.newSimple}.`,
        file: fileRel,
        line: lineNo,
        suggestion: `Replace ${cls.oldSimple} with ${cls.newSimple} (import ${cls.newFqn}).`,
      });
    } else {
      issues.push({
        id: 'PL010',
        severity: 'error',
        category: 'fabric-api',
        message: `Fabric API class ${cls.oldSimple} (${cls.oldFqn}) was renamed in Fabric API 26.1 to ${cls.newSimple} (${cls.newFqn}).`,
        file: fileRel,
        line: lineNo,
        suggestion: `Use ${cls.newFqn} instead of ${cls.oldFqn}.`,
      });
    }
  };

  // Pass 1 — imports.
  for (let i = 0; i < codeLines.length; i++) {
    const imp = /^\s*import\s+(static\s+)?([A-Za-z0-9_.$*]+)\s*;/.exec(codeLines[i]);
    if (!imp) continue;
    const isStatic = Boolean(imp[1]);
    const fqn = imp[2];
    const lineNo = i + 1;
    if (fqn.endsWith('.*')) {
      // Wildcard import of an old Fabric API package: remember the old simple
      // names so qualified usages (`KEYBINDING_HELPER.xyz`) are still caught.
      if (!isStatic) {
        const pkg = fqn.slice(0, -2);
        for (const cls of RENAMES.allClasses) {
          const oldPkg = cls.oldFqn.slice(0, cls.oldFqn.lastIndexOf('.'));
          if (oldPkg === pkg && !imports.has(cls.oldSimple)) {
            imports.set(cls.oldSimple, cls.oldFqn);
            if (!oldImports.has(cls.oldSimple)) oldImports.set(cls.oldSimple, cls);
          }
        }
      }
      continue;
    }

    if (isStatic) {
      const dot = fqn.lastIndexOf('.');
      const owner = fqn.slice(0, dot);
      const member = fqn.slice(dot + 1);
      const renamedMember = lookupMemberRename(owner, member);
      if (renamedMember) {
        staticMemberImports.push({ owner, oldMember: member, newMember: renamedMember });
        if (mojmap) {
          const display = owner.slice(owner.lastIndexOf('.') + 1);
          pushMember(lineNo, display, owner, member, renamedMember);
        }
      }
      const cls = RENAMES.classMap.get(fqn);
      if (cls && mojmap) pushOldClass(lineNo, cls, 'import');
      continue;
    }

    const simple = fqn.slice(fqn.lastIndexOf('.') + 1);
    imports.set(simple, fqn);

    if (mojmap) {
      const yarnNew = YARN_VANILLA_MAP.get(fqn);
      if (yarnNew) {
        issues.push({
          id: 'PL017',
          severity: 'error',
          category: 'mappings',
          message: `Yarn-era vanilla import ${fqn} is not available in Mojang mappings; use ${yarnNew} for Minecraft ${target}.`,
          file: fileRel,
          line: lineNo,
          suggestion: `Import ${yarnNew} instead of ${fqn} (Mojang mappings).`,
        });
      }
    }

    const cls = RENAMES.classMap.get(fqn);
    if (cls) {
      if (!oldImports.has(cls.oldSimple)) oldImports.set(cls.oldSimple, cls);
      if (mojmap) pushOldClass(lineNo, cls, 'import');
    }
  }

  // Pass 2 — code lines (comments stripped).
  for (let i = 0; i < codeLines.length; i++) {
    const line = codeLines[i];
    if (!line.trim()) continue;
    const lineNo = i + 1;

    // PL014 — raw OpenGL (also matches `import org.lwjgl.opengl.*` lines).
    if (blaze3d) {
      const gl = RAW_GL_RE.exec(line);
      if (gl) {
        issues.push({
          id: 'PL014',
          severity: 'error',
          category: 'render',
          message: `Raw OpenGL usage (${gl[0]}) is not supported on Minecraft ${target}; 26.2+ rendering must use Blaze3D.`,
          file: fileRel,
          line: lineNo,
          suggestion: 'Migrate raw OpenGL calls to Blaze3D (see the Fabric 26.2 porting guide).',
        });
      }
    }

    if (/^\s*(import|package)\b/.test(line)) continue;
    if (!mojmap) continue;

    // PL017 — Yarn-era vanilla FQNs used inline (imports handled above).
    for (const yarn of YARN_VANILLA_RENAMES) {
      if (!yarn.pattern.test(line)) continue;
      issues.push({
        id: 'PL017',
        severity: 'error',
        category: 'mappings',
        message: `Yarn-era vanilla class ${yarn.oldFqn} is not available in Mojang mappings; use ${yarn.newFqn} for Minecraft ${target}.`,
        file: fileRel,
        line: lineNo,
        suggestion: `Replace ${yarn.oldFqn} with ${yarn.newFqn} (Mojang mappings).`,
      });
    }

    // PL010 — simple-name usage of imported old Fabric API classes.
    for (const [oldSimple, cls] of oldImports) {
      if (new RegExp(`\\b${escapeRegExp(oldSimple)}\\b`).test(line)) {
        pushOldClass(lineNo, cls, 'simple');
      }
    }

    // PL010 / PL011 — qualified references `Holder.MEMBER`.
    const twoPart = /\b([A-Z][A-Za-z0-9_]*)\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
    let m;
    while ((m = twoPart.exec(line)) !== null) {
      const ownerDisplay = m[1];
      const member = m[2];
      const ownerFqn = resolveOwnerFqn(ownerDisplay, imports, filePackage);
      if (!ownerFqn) continue;
      const renamed = lookupMemberRename(ownerFqn, member);
      if (renamed) pushMember(lineNo, ownerDisplay, ownerFqn, member, renamed);
      const nestedCls =
        RENAMES.classMap.get(`${ownerFqn}.${member}`) ?? RENAMES.classMap.get(`${ownerFqn}$${member}`);
      if (nestedCls) pushOldClass(lineNo, nestedCls, 'inline');
    }

    // Nested-holder forms such as `Outer.Inner.MEMBER`.
    const threePart =
      /\b([A-Z][A-Za-z0-9_]*)\s*\.\s*([A-Z][A-Za-z0-9_]*)\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
    while ((m = threePart.exec(line)) !== null) {
      const outerDisplay = m[1];
      const inner = m[2];
      const member = m[3];
      const outerFqn = resolveOwnerFqn(outerDisplay, imports, filePackage);
      if (!outerFqn) continue;
      const nestedRaw = `${outerFqn}$${inner}`;
      const nestedDotted = `${outerFqn}.${inner}`;
      const ownerDisplay = `${outerDisplay}.${inner}`;
      const renamed =
        lookupMemberRename(nestedRaw, member) ?? lookupMemberRename(nestedDotted, member);
      if (renamed) pushMember(lineNo, ownerDisplay, nestedRaw, member, renamed);
      const nestedCls = RENAMES.classMap.get(nestedRaw) ?? RENAMES.classMap.get(nestedDotted);
      if (nestedCls) pushOldClass(lineNo, nestedCls, 'inline');
    }

    // Static imports used without qualification.
    for (const sm of staticMemberImports) {
      if (!new RegExp(`\\b${escapeRegExp(sm.oldMember)}\\b`).test(line)) continue;
      const display = sm.owner.slice(sm.owner.lastIndexOf('.') + 1);
      pushMember(lineNo, display, sm.owner, sm.oldMember, sm.newMember);
    }

    // Fully-qualified old Fabric API class usage.
    if (line.includes('net.fabricmc.')) {
      for (const cls of RENAMES.allClasses) {
        const idx = line.indexOf(cls.oldFqn);
        if (idx < 0) continue;
        const before = idx > 0 ? line[idx - 1] : '';
        const after = line[idx + cls.oldFqn.length] ?? '';
        if (/[A-Za-z0-9_$]/.test(before) || /[A-Za-z0-9_$]/.test(after)) continue;
        pushOldClass(lineNo, cls, 'inline');
      }
    }
  }
}

/* -------------------------------------------------------------------------- *
 * Project summary + result finalisation
 * -------------------------------------------------------------------------- */

function projectSummary(project, { hasYarn = false, javaRelease = null, modData = null } = {}) {
  const mod = modData && typeof modData === 'object' ? modData : null;
  return {
    minecraftVersion: project.minecraft?.version ?? null,
    loaderVersion: project.loader?.version ?? null,
    loomVersion: project.loom?.version ?? null,
    gradleVersion: project.gradle?.version ?? null,
    mappings: project.mappings?.mappings ?? 'unknown',
    hasYarn: Boolean(hasYarn),
    modId: mod ? mod.id ?? null : null,
    modVersion: mod ? mod.version ?? null : null,
    javaRelease: javaRelease ?? null,
  };
}

function compareIssues(a, b) {
  const fa = a.file ?? '\uffff';
  const fb = b.file ?? '\uffff';
  if (fa !== fb) return fa < fb ? -1 : 1;
  const la = a.line ?? 0;
  const lb = b.line ?? 0;
  if (la !== lb) return la - lb;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  if (a.message !== b.message) return a.message < b.message ? -1 : 1;
  return 0;
}

function finalize(root, target, project, issues) {
  const seen = new Set();
  const unique = [];
  for (const issue of issues) {
    const key = [issue.id, issue.file ?? '', issue.line ?? '', issue.message].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(issue);
  }
  unique.sort(compareIssues);

  const counts = { error: 0, warn: 0, info: 0 };
  for (const issue of unique) {
    if (Object.prototype.hasOwnProperty.call(counts, issue.severity)) counts[issue.severity] += 1;
  }
  return {
    root,
    target,
    project,
    issues: unique,
    counts,
    ok: counts.error === 0,
  };
}

/* -------------------------------------------------------------------------- *
 * Public API
 * -------------------------------------------------------------------------- */

/**
 * Scan a Fabric mod project for migration blockers toward `target`.
 * Read-only; never writes to the project.
 *
 * @param {string} root project directory
 * @param {{ target?: string }} [options]
 * @returns {{
 *   root: string,
 *   target: string,
 *   project: {
 *     minecraftVersion: string|null,
 *     loaderVersion: string|null,
 *     loomVersion: string|null,
 *     gradleVersion: string|null,
 *     mappings: string,
 *     hasYarn: boolean,
 *     modId: string|null,
 *     modVersion: string|null,
 *     javaRelease: number|null,
 *   },
 *   issues: Array<{
 *     id: string,
 *     severity: 'error'|'warn'|'info',
 *     category: string,
 *     message: string,
 *     file?: string,
 *     line?: number,
 *     suggestion?: string,
 *   }>,
 *   counts: { error: number, warn: number, info: number },
 *   ok: boolean,
 * }}
 */
export function scanProject(root, { target = '26.4' } = {}) {
  const project = loadProject(root);
  const absRoot = project.root;
  const scanTarget =
    typeof target === 'string' && target.trim() ? target.trim() : '26.4';

  /** @type {Array<any>} */
  const issues = [];
  const push = (issue) => issues.push(issue);

  // Not a mod project at all: bail out with a single, clear issue.
  if (!isFabricModProject(absRoot)) {
    push({
      id: 'PL021',
      severity: 'error',
      category: 'unknown',
      message: 'No build.gradle(.kts) or fabric.mod.json found; this does not look like a Fabric mod project.',
      suggestion: 'Run portloop scan on a Fabric mod project root.',
    });
    return finalize(
      absRoot,
      scanTarget,
      projectSummary(project, { hasYarn: project.mappings.mappings === 'yarn' }),
      issues,
    );
  }

  const mojmap = requiresMojangMappings(scanTarget);
  const blaze3d = requiresBlaze3d(scanTarget);
  const recJava = recommendedJava(scanTarget);
  const recGradle = recommendedGradle(scanTarget);
  const recLoader = recommendedLoader(scanTarget);
  const recLoom = recommendedLoom(scanTarget);
  const recFabricApi = recommendedFabricApi(scanTarget);

  /* ------------------------------ inputs ------------------------------ */

  const buildFiles = [];
  for (const name of ['build.gradle', 'build.gradle.kts']) {
    const abs = path.join(absRoot, name);
    const text = tryReadText(abs);
    if (text !== null) buildFiles.push({ abs, name, text, codeLines: stripComments(text) });
  }

  const propsText = tryReadText(path.join(absRoot, 'gradle.properties'));
  const props = propsText ? parseProperties(propsText) : {};
  let hasYarn = project.mappings.mappings === 'yarn' || Boolean(props.yarn_mappings);

  const modJson = project.modJson;
  let modJsonText = null;
  let modData = null;
  let modFileRel = null;

  if (!modJson) {
    push({
      id: 'PL020',
      severity: 'warn',
      category: 'mod-json',
      message: 'No src/main/resources/fabric.mod.json found; mod metadata and dependency constraints cannot be checked.',
      suggestion: 'Add fabric.mod.json with id, version and depends.',
    });
  } else {
    modFileRel = relPath(absRoot, modJson.file);
    modJsonText = tryReadText(modJson.file);
    if (!modJson.json || typeof modJson.json !== 'object' || Array.isArray(modJson.json)) {
      const detail = modJson.parseError ?? 'expected a JSON object';
      push({
        id: 'PL020',
        severity: 'error',
        category: 'mod-json',
        message: `fabric.mod.json is not valid JSON: ${detail}.`,
        file: modFileRel,
        suggestion: 'Fix the JSON syntax in fabric.mod.json.',
      });
    } else {
      modData = modJson.json;
    }
  }
  const depends =
    modData && modData.depends && typeof modData.depends === 'object' && !Array.isArray(modData.depends)
      ? modData.depends
      : {};

  /* --------------------------- build.gradle --------------------------- */

  const javaValues = [];
  let javaRelease = null;

  for (const bf of buildFiles) {
    const configurations = new Set(); // avoid duplicates on a single line
    for (let i = 0; i < bf.codeLines.length; i++) {
      const line = bf.codeLines[i];
      const lineNo = i + 1;

      // Java release directives (options.release / JavaVersion / toolchains).
      const found = new Set();
      const patterns = [
        /options\.release\s*=\s*(\d+)/,
        /\.release\.set\(\s*(\d+)\s*\)/,
        /JavaVersion\.VERSION_(\d+)/,
        /JavaLanguageVersion\.of\(\s*(\d+)\s*\)/,
        /jvmToolchain\(\s*(\d+)\s*\)/,
        /(?:sourceCompatibility|targetCompatibility)\s*=\s*['"]?(?:1\.)?(\d+)['"]?/,
      ];
      for (const re of patterns) {
        const match = re.exec(line);
        if (match) found.add(parseInt(match[1], 10));
      }
      for (const value of found) {
        javaValues.push({ value, file: bf.name, line: lineNo, hint: line });
        if (javaRelease === null || value > javaRelease) javaRelease = value;
      }

      // Yarn mappings / hasYarn.
      if (YARN_BUILD_RE.test(line)) {
        hasYarn = true;
        if (mojmap) {
          push({
            id: 'PL002',
            severity: 'error',
            category: 'mappings',
            message: `Yarn mappings are configured in ${bf.name}; Minecraft ${scanTarget} is unobfuscated and uses Mojang mappings.`,
            file: bf.name,
            line: lineNo,
            suggestion: `Remove the mappings "net.fabricmc:yarn:..." line from ${bf.name}.`,
          });
        }
      }

      if (mojmap) {
        // PL001 — legacy Loom plugin id.
        const loomMatch = LEGACY_LOOM_RE.exec(line);
        if (loomMatch) {
          const pluginId = loomMatch[1] ?? loomMatch[2];
          push({
            id: 'PL001',
            severity: 'error',
            category: 'build',
            message: `Legacy Loom plugin id '${pluginId}' is not supported for Minecraft ${scanTarget}; use 'net.fabricmc.fabric-loom'.`,
            file: bf.name,
            line: lineNo,
            suggestion: `Use id 'net.fabricmc.fabric-loom' version '${recLoom}' in the plugins block.`,
          });
        }

        // PL006 — legacy mod* dependency configurations.
        configurations.clear();
        MOD_CONFIG_RE.lastIndex = 0;
        let mm;
        while ((mm = MOD_CONFIG_RE.exec(line)) !== null) {
          const config = mm[1];
          if (configurations.has(config)) continue;
          configurations.add(config);
          const replacement = CONFIG_REPLACEMENTS[config] ?? 'implementation';
          push({
            id: 'PL006',
            severity: 'error',
            category: 'build',
            message: `Legacy '${config}' dependency configuration is removed with the unobfuscated Loom plugin; use '${replacement}'.`,
            file: bf.name,
            line: lineNo,
            suggestion: `Replace '${config}' with '${replacement}'.`,
          });
        }

        // PL007 — legacy remapJar task.
        if (REMAP_JAR_RE.test(line)) {
          push({
            id: 'PL007',
            severity: 'error',
            category: 'build',
            message: 'Legacy remapJar task is not available with the unobfuscated Loom plugin.',
            file: bf.name,
            line: lineNo,
            suggestion: 'Rename the remapJar block/task to jar.',
          });
        }
      }
    }
  }

  // PL003 — Java release below target.
  for (const jv of javaValues) {
    if (jv.value >= recJava) continue;
    let suggestion = `Set options.release = ${recJava}.`;
    if (/JavaVersion\.VERSION_/.test(jv.hint)) {
      suggestion = `Use JavaVersion.VERSION_${recJava}.`;
    } else if (/JavaLanguageVersion\.of|jvmToolchain/.test(jv.hint)) {
      suggestion = `Use JavaLanguageVersion.of(${recJava}).`;
    } else if (/sourceCompatibility|targetCompatibility/.test(jv.hint)) {
      suggestion = `Set sourceCompatibility/targetCompatibility to ${recJava}.`;
    }
    push({
      id: 'PL003',
      severity: 'error',
      category: 'java',
      message: `Java release ${jv.value} is below the required Java ${recJava} for Minecraft ${scanTarget}.`,
      file: jv.file,
      line: jv.line,
      suggestion,
    });
  }

  // PL008 — missing fabric-api dependency.
  const hasFabricApiDep = buildFiles.some((bf) =>
    /net\.fabricmc\.fabric-api(?::fabric-api)?/.test(bf.codeLines.join('\n')),
  );
  if (!hasFabricApiDep) {
    const usesFabricApi = (project.sourceFiles ?? []).some((sourceFile) => {
      const text = tryReadText(sourceFile);
      return text !== null && stripComments(text).some((line) => line.includes('net.fabricmc.fabric.api.'));
    });
    const bf = buildFiles[0];
    let line;
    if (bf) line = findLine(bf.text, /^\s*dependencies\s*\{/) ?? 1;
    push({
      id: 'PL008',
      severity: usesFabricApi ? 'error' : 'warn',
      category: 'fabric-api',
      message: usesFabricApi
        ? 'Project imports Fabric API but does not declare the fabric-api dependency in build.gradle.'
        : 'No fabric-api dependency is declared in build.gradle.',
      ...(bf ? { file: bf.name } : {}),
      ...(line ? { line } : {}),
      suggestion: `Add implementation "net.fabricmc.fabric-api:fabric-api:${recFabricApi}" to dependencies.`,
    });
  }

  /* ------------------------- gradle.properties ------------------------ */

  if (props.yarn_mappings) {
    hasYarn = true;
    if (mojmap) {
      push({
        id: 'PL002',
        severity: 'error',
        category: 'mappings',
        message: `Yarn mappings (yarn_mappings=${props.yarn_mappings}) are no longer used: Minecraft ${scanTarget} is unobfuscated and uses Mojang mappings.`,
        file: 'gradle.properties',
        line: findPropertyLine(propsText, ['yarn_mappings']),
        suggestion: 'Remove the yarn_mappings line from gradle.properties.',
      });
    }
  }

  // PL005 — Fabric Loader below recommended.
  const loaderVersion = project.loader.version;
  if (loaderVersion && compareVersions(loaderVersion, recLoader) < 0) {
    const loc = locateSource(absRoot, project.loader.source);
    push({
      id: 'PL005',
      severity: 'warn',
      category: 'build',
      message: `Fabric Loader ${loaderVersion} is below the recommended ${recLoader} for Minecraft ${scanTarget}.`,
      ...loc,
      suggestion: `Set loader_version=${recLoader} (or newer).`,
    });
  }

  // PL018 — Loom version below recommended.
  const loomVersion = project.loom.version;
  if (loomVersion && compareVersions(loomVersion, recLoom) < 0) {
    const loc = locateSource(absRoot, project.loom.source);
    push({
      id: 'PL018',
      severity: 'warn',
      category: 'build',
      message: `Loom ${loomVersion} is below the recommended ${recLoom} for Minecraft ${scanTarget}.`,
      ...loc,
      suggestion: `Set loom_version=${recLoom}.`,
    });
  }

  // PL004 / PL022 — Gradle wrapper.
  const gradleVersion = project.gradle.version;
  if (gradleVersion && compareVersions(gradleVersion, recGradle) < 0) {
    let file = 'gradle/wrapper/gradle-wrapper.properties';
    let line;
    if (project.gradle.file) {
      file = relPath(absRoot, project.gradle.file);
      line = findLine(tryReadText(project.gradle.file), /distributionUrl\s*=/);
    }
    push({
      id: 'PL004',
      severity: 'warn',
      category: 'build',
      message: `Gradle wrapper ${gradleVersion} is below the recommended ${recGradle} for Minecraft ${scanTarget}.`,
      file,
      ...(line ? { line } : {}),
      suggestion: `Update distributionUrl to gradle-${recGradle}-bin.zip.`,
    });
  } else if (!gradleVersion) {
    push({
      id: 'PL022',
      severity: 'info',
      category: 'build',
      message: `No usable Gradle wrapper found (gradle/wrapper/gradle-wrapper.properties); Gradle ${recGradle} is recommended for Minecraft ${scanTarget}.`,
      ...(project.gradle.file ? { file: relPath(absRoot, project.gradle.file) } : {}),
      suggestion: `Run: gradle wrapper --gradle-version ${recGradle}`,
    });
  }

  /* -------------------------- fabric.mod.json ------------------------- */

  if (modData) {
    // PL009 — legacy `fabric` mod id dependency.
    if (Object.prototype.hasOwnProperty.call(depends, 'fabric')) {
      push({
        id: 'PL009',
        severity: 'error',
        category: 'mod-json',
        message: "fabric.mod.json depends on the legacy 'fabric' mod id; Fabric API's mod id is 'fabric-api'.",
        file: modFileRel,
        line: findJsonKeyLine(modJsonText, 'fabric'),
        suggestion: 'Replace "fabric" with "fabric-api" in depends.',
      });
    }

    // PL015 — outdated minecraft dependency constraint.
    if (depends.minecraft !== undefined) {
      const accepted = constraintAcceptsTarget(depends.minecraft, scanTarget);
      if (!accepted) {
        const declared = Array.isArray(depends.minecraft)
          ? depends.minecraft.join(' || ')
          : String(depends.minecraft);
        push({
          id: 'PL015',
          severity: 'error',
          category: 'mod-json',
          message: `fabric.mod.json minecraft dependency "${declared}" is outdated for target ${scanTarget}; it does not accept Minecraft ${scanTarget}.`,
          file: modFileRel,
          line: findJsonKeyLine(modJsonText, 'minecraft'),
          suggestion: `Set "minecraft": "~${scanTarget}".`,
        });
      }
    }

    // PL016 — fabricloader constraint below recommended. `*` (no lower bound)
    // passes: it does not pin an outdated loader.
    if (depends.fabricloader !== undefined) {
      const min = minRequiredVersion(depends.fabricloader);
      if (min !== null && compareVersions(min, recLoader) < 0) {
        const declared = Array.isArray(depends.fabricloader)
          ? depends.fabricloader.join(' || ')
          : String(depends.fabricloader);
        push({
          id: 'PL016',
          severity: 'warn',
          category: 'mod-json',
          message: `fabricloader dependency "${declared}" is below the recommended >=${recLoader} for Minecraft ${scanTarget}.`,
          file: modFileRel,
          line: findJsonKeyLine(modJsonText, 'fabricloader'),
          suggestion: `Set "fabricloader": ">=${recLoader}".`,
        });
      }
    }

    // PL019 — java dependency constraint below recommended.
    if (depends.java !== undefined) {
      const min = minRequiredVersion(depends.java);
      if (min !== null && compareVersions(min, recJava) < 0) {
        const declared = Array.isArray(depends.java)
          ? depends.java.join(' || ')
          : String(depends.java);
        push({
          id: 'PL019',
          severity: 'warn',
          category: 'java',
          message: `fabric.mod.json requires java "${declared}", below the recommended >=${recJava} for Minecraft ${scanTarget}.`,
          file: modFileRel,
          line: findJsonKeyLine(modJsonText, 'java'),
          suggestion: `Set "java": ">=${recJava}".`,
        });
      }
    }
  }

  // Fall back to the fabric.mod.json java constraint when build.gradle has none.
  if (javaRelease === null && modData && modData.depends && modData.depends.java !== undefined) {
    const min = minRequiredVersion(modData.depends.java);
    if (min) javaRelease = parseInt(min.split('.')[0], 10);
  }

  /* ----------------------- mixins / access wideners ------------------- */

  for (const mixinFile of project.mixinFiles ?? []) {
    if (!mixinFile.endsWith('.mixins.json')) continue;
    const text = tryReadText(mixinFile);
    if (text === null) continue;
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    let level =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed.compatibilityLevel
        : undefined;
    if (typeof level !== 'string') {
      const m = /"compatibilityLevel"\s*:\s*"([^"]+)"/.exec(text);
      level = m ? m[1] : undefined;
    }
    if (typeof level !== 'string') continue;
    const m = /^JAVA_(\d+)$/.exec(level);
    if (!m) continue;
    if (parseInt(m[1], 10) >= recJava) continue;
    push({
      id: 'PL012',
      severity: 'error',
      category: 'mixin',
      message: `Mixin compatibilityLevel "${level}" is below the required JAVA_${recJava} for Minecraft ${scanTarget}.`,
      file: relPath(absRoot, mixinFile),
      line: findLine(text, /"compatibilityLevel"\s*:/),
      suggestion: `Set "compatibilityLevel": "JAVA_${recJava}".`,
    });
  }

  if (mojmap) {
    for (const awFile of project.accessWideners ?? []) {
      const text = tryReadText(awFile);
      if (text === null) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const m = /^\s*accessWidener\s+v(\d+)\s+([A-Za-z0-9_-]+)/.exec(lines[i]);
        if (!m) continue;
        if (m[2] === 'named') {
          push({
            id: 'PL013',
            severity: 'error',
            category: 'access-widener',
            message: `Access widener uses the Yarn-only 'named' namespace; Minecraft ${scanTarget} is unobfuscated and requires 'official'.`,
            file: relPath(absRoot, awFile),
            line: i + 1,
            suggestion: `Change the header to 'accessWidener v${m[1]} official'.`,
          });
        }
        break;
      }
    }
  }

  /* ---------------------------- Java sources -------------------------- */

  const javaCtx = { target: scanTarget, mojmap, blaze3d, issues };
  for (const sourceFile of project.sourceFiles ?? []) {
    scanJavaFile(sourceFile, relPath(absRoot, sourceFile), javaCtx);
  }

  /* ------------------------------ result ------------------------------ */

  return finalize(
    absRoot,
    scanTarget,
    projectSummary(project, { hasYarn, javaRelease, modData }),
    issues,
  );
}
