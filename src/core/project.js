import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['.git', '.gradle', 'build', 'out', 'run', 'node_modules', '.idea', 'bin', 'target']);

/**
 * Recursively list files under `dir`, skipping build/VCS noise.
 * @param {string} dir
 * @param {string} [base]
 * @returns {string[]} absolute paths
 */
export function walk(dir, base = dir) {
  /** @type {string[]} */
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      out.push(...walk(path.join(dir, entry.name), base));
    } else if (entry.isFile()) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

/** @param {string} file */
export function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

/** @param {string} file */
export function tryReadText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parse a .properties file into a plain object (last key wins, minimal escapes).
 * @param {string} text
 * @returns {Record<string,string>}
 */
export function parseProperties(text) {
  /** @type {Record<string,string>} */
  const props = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    const eq = line.indexOf('=');
    const colon = line.indexOf(':');
    let idx = -1;
    if (eq >= 0 && colon >= 0) idx = Math.min(eq, colon);
    else idx = Math.max(eq, colon);
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim().replace(/\\:/g, ':').replace(/\\=/g, '=');
    if (key) props[key] = value;
  }
  return props;
}

/**
 * Extract the minecraft version from gradle.properties or build.gradle.
 * @param {string} root
 * @returns {{ version: string|null, source: string|null }}
 */
export function readMinecraftVersion(root) {
  const gradleProps = tryReadText(path.join(root, 'gradle.properties'));
  if (gradleProps) {
    const props = parseProperties(gradleProps);
    for (const key of ['minecraft_version', 'minecraftVersion', 'mc_version', 'minecraft']) {
      if (props[key]) return { version: props[key], source: `gradle.properties:${key}` };
    }
  }
  for (const name of ['build.gradle', 'build.gradle.kts']) {
    const text = tryReadText(path.join(root, name));
    if (!text) continue;
    const m = text.match(/com\.mojang:minecraft:([0-9][\w.-]*)/);
    if (m) return { version: m[1], source: `${name}:com.mojang:minecraft` };
    const m2 = text.match(/minecraft_version\s*=\s*["']([^"']+)["']/);
    if (m2) return { version: m2[1], source: `${name}:minecraft_version` };
  }
  return { version: null, source: null };
}

/**
 * Extract the Fabric Loader version from gradle.properties or build.gradle.
 * @param {string} root
 * @returns {{ version: string|null, source: string|null }}
 */
export function readLoaderVersion(root) {
  const gradleProps = tryReadText(path.join(root, 'gradle.properties'));
  if (gradleProps) {
    const props = parseProperties(gradleProps);
    for (const key of ['loader_version', 'fabric_loader_version', 'fabricLoaderVersion']) {
      if (props[key]) return { version: props[key], source: `gradle.properties:${key}` };
    }
  }
  for (const name of ['build.gradle', 'build.gradle.kts']) {
    const text = tryReadText(path.join(root, name));
    if (!text) continue;
    const m = text.match(/net\.fabricmc:fabric-loader:([0-9][\w.+-]*)/);
    if (m) return { version: m[1], source: `${name}:fabric-loader` };
  }
  return { version: null, source: null };
}

/**
 * Extract the Loom plugin/version from build.gradle or gradle.properties.
 * @param {string} root
 * @returns {{ id: string|null, version: string|null, legacyPlugin: boolean, source: string|null }}
 */
export function readLoom(root) {
  const gradleProps = tryReadText(path.join(root, 'gradle.properties'));
  const props = gradleProps ? parseProperties(gradleProps) : {};
  for (const name of ['build.gradle', 'build.gradle.kts']) {
    const text = tryReadText(path.join(root, name));
    if (!text) continue;
    // Groovy: id 'net.fabricmc.fabric-loom-remap' version '1.14'
    let m = text.match(/id\s+['"](net\.fabricmc\.fabric-loom(?:-remap)?)['"]\s+version\s+['"]([^'"]+)['"]/);
    if (m) {
      return {
        id: m[1],
        version: props.loom_version ?? m[2],
        legacyPlugin: m[1] === 'net.fabricmc.fabric-loom-remap',
        source: `${name}:plugins`,
      };
    }
    // Kotlin DSL: id("net.fabricmc.fabric-loom") version "1.19"
    m = text.match(/id\s*\(\s*["'](net\.fabricmc\.fabric-loom(?:-remap)?)["']\s*\)\s*version\s*["']([^"']+)["']/);
    if (m) {
      return {
        id: m[1],
        version: props.loom_version ?? m[2],
        legacyPlugin: m[1] === 'net.fabricmc.fabric-loom-remap',
        source: `${name}:plugins`,
      };
    }
  }
  if (props.loom_version) {
    return { id: null, version: props.loom_version, legacyPlugin: false, source: 'gradle.properties:loom_version' };
  }
  return { id: null, version: null, legacyPlugin: false, source: null };
}

/**
 * Detect mappings style: 'yarn' when yarn mappings are configured, else 'mojmap' when 26.x.
 * @param {string} root
 * @param {string|null} mcVersion
 * @returns {{ mappings: 'yarn'|'mojmap'|'unknown', yarnVersion: string|null, source: string|null }}
 */
export function readMappings(root, mcVersion) {
  const gradleProps = tryReadText(path.join(root, 'gradle.properties'));
  const props = gradleProps ? parseProperties(gradleProps) : {};
  if (props.yarn_mappings) {
    return { mappings: 'yarn', yarnVersion: props.yarn_mappings, source: 'gradle.properties:yarn_mappings' };
  }
  for (const name of ['build.gradle', 'build.gradle.kts']) {
    const text = tryReadText(path.join(root, name));
    if (!text) continue;
    const m = text.match(/net\.fabricmc:yarn:([^"'\s)]+)/);
    if (m) return { mappings: 'yarn', yarnVersion: m[1], source: `${name}:yarn` };
  }
  if (mcVersion && /^(\d{2})\./.test(mcVersion) && parseInt(mcVersion, 10) >= 26) {
    return { mappings: 'mojmap', yarnVersion: null, source: 'inferred:26.x-unobfuscated' };
  }
  return { mappings: 'unknown', yarnVersion: null, source: null };
}

/**
 * Extract the Gradle distribution version from the wrapper properties.
 * @param {string} root
 */
export function readGradleWrapper(root) {
  const file = path.join(root, 'gradle', 'wrapper', 'gradle-wrapper.properties');
  const text = tryReadText(file);
  if (!text) return { version: null, file: null, source: null };
  const m = text.match(/gradle-([0-9][\w.-]*)-(?:bin|all)\.zip/);
  return { version: m ? m[1] : null, file, source: 'gradle/wrapper/gradle-wrapper.properties' };
}

/**
 * Read fabric.mod.json (if present).
 * @param {string} root
 * @returns {{ file: string, json: any } | null}
 */
export function readModJson(root) {
  const file = path.join(root, 'src', 'main', 'resources', 'fabric.mod.json');
  const text = tryReadText(file);
  if (!text) return null;
  try {
    return { file, json: JSON.parse(text) };
  } catch (err) {
    return { file, json: null, parseError: err.message };
  }
}

/**
 * Load a complete project snapshot.
 * @param {string} root
 */
export function loadProject(root) {
  const absRoot = path.resolve(root);
  if (!exists(absRoot)) {
    throw new Error(`Project directory not found: ${absRoot}`);
  }
  const files = walk(absRoot);
  const mc = readMinecraftVersion(absRoot);
  const loader = readLoaderVersion(absRoot);
  const loom = readLoom(absRoot);
  const mappings = readMappings(absRoot, mc.version);
  const wrapper = readGradleWrapper(absRoot);
  const modJson = readModJson(absRoot);
  const sourceFiles = files.filter((f) => f.endsWith('.java'));
  const resourceFiles = files.filter((f) => f.includes(`${path.sep}resources${path.sep}`));
  const mixinFiles = files.filter((f) => /\.mixins\.json$/.test(f) || /mixins\..*\.json$/.test(path.basename(f)));
  const accessWideners = files.filter((f) => f.endsWith('.accesswidener'));
  const gradleFiles = files.filter((f) => /(^|[\\/])(build\.gradle(\.kts)?|settings\.gradle(\.kts)?|gradle\.properties)$/.test(f));
  const hasGradlew = exists(path.join(absRoot, 'gradlew')) || exists(path.join(absRoot, 'gradlew.bat'));

  return {
    root: absRoot,
    files,
    gradleFiles,
    sourceFiles,
    resourceFiles,
    mixinFiles,
    accessWideners,
    hasGradlew,
    minecraft: mc,
    loader,
    loom,
    mappings,
    gradle: wrapper,
    modJson,
  };
}

/**
 * Minimal check whether a directory looks like a Fabric/Java mod project.
 * @param {string} root
 */
export function isFabricModProject(root) {
  const hasBuild = exists(path.join(root, 'build.gradle')) || exists(path.join(root, 'build.gradle.kts'));
  const hasModJson = exists(path.join(root, 'src', 'main', 'resources', 'fabric.mod.json'));
  return hasBuild || hasModJson;
}
