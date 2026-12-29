/**
 * Version knowledge base for Fabric tooling across the 1.21.11 -> 26.x boundary.
 * Sources: Fabric blog posts 26.1 (2026-03-14), 26.2 (2026-06-15), 26.3 (2026-09-15),
 * 26.4 (2026-12-08), 1.21.11 (2025-12-05); Fabric docs "Porting to 26.4";
 * Fabric maven metadata snapshots taken 2026-12-29.
 */

export const LATEST_TARGET = '26.4';

/** @typedef {{ obfuscated: boolean, loom: string, gradle: string, loader: string, java: number, fabricApi: string|null, mappings: 'yarn'|'mojmap', released: string }} VersionInfo */

/** @type {Record<string, VersionInfo>} */
export const VERSIONS = {
  '1.21.11': {
    obfuscated: true,
    loom: '1.14.10',
    gradle: '8.14',
    loader: '0.18.1',
    java: 21,
    fabricApi: null,
    mappings: 'yarn',
    released: '2025-12-05',
  },
  '26.1': {
    obfuscated: false,
    loom: '1.15.5',
    gradle: '9.4.0',
    loader: '0.18.4',
    java: 25,
    fabricApi: '0.155.5+26.1.2',
    mappings: 'mojmap',
    released: '2026-03-14',
  },
  '26.2': {
    obfuscated: false,
    loom: '1.17.21',
    gradle: '9.5.1',
    loader: '0.19.3',
    java: 25,
    fabricApi: '0.161.2+26.2',
    mappings: 'mojmap',
    released: '2026-06-15',
  },
  '26.3': {
    obfuscated: false,
    loom: '1.17.21',
    gradle: '9.6.0',
    loader: '0.19.5',
    java: 25,
    fabricApi: '0.170.0+26.3',
    mappings: 'mojmap',
    released: '2026-09-15',
  },
  '26.4': {
    obfuscated: false,
    loom: '1.19.7',
    gradle: '9.8.0',
    loader: '0.20.1',
    java: 25,
    fabricApi: '0.170.1+26.4.1',
    mappings: 'mojmap',
    released: '2026-12-08',
  },
};

/** Ordered known versions, oldest first. */
export const VERSION_ORDER = Object.keys(VERSIONS);

/**
 * Resolve a Minecraft version string to a known version entry.
 * Accepts exact keys and patch variants such as "26.4.1" or "26.1.2".
 * @param {string|null|undefined} version
 * @returns {{ key: string, info: VersionInfo } | null}
 */
export function resolveVersion(version) {
  if (!version || typeof version !== 'string') return null;
  const v = version.trim();
  if (VERSIONS[v]) return { key: v, info: VERSIONS[v] };
  // "26.4.1" -> "26.4", "26.1.2" -> "26.1"
  const parts = v.split('.');
  if (parts.length >= 2) {
    const two = parts.slice(0, 2).join('.');
    if (VERSIONS[two]) return { key: two, info: VERSIONS[two] };
  }
  return null;
}

/** @param {string|null|undefined} version */
export function getVersionInfo(version) {
  return resolveVersion(version)?.info ?? null;
}

/**
 * Numeric semver-ish comparison for Minecraft versions like "1.21.11" and "26.1".
 * @param {string} a
 * @param {string} b
 * @returns {number} negative if a < b, 0 if equal, positive if a > b
 */
export function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/**
 * True when `version` is at or after `target` (numeric compare).
 * @param {string} version
 * @param {string} target
 */
export function isAtLeast(version, target) {
  return compareVersions(version, target) >= 0;
}

/** Minecraft versions that removed Yarn / obfuscation (26.1+). */
export function requiresMojangMappings(version) {
  const info = getVersionInfo(version);
  return info ? info.mappings === 'mojmap' : isAtLeast(version, '26.1');
}

/** True when version is 26.2+ (Blaze3D/OpenGL migration matters). */
export function requiresBlaze3d(version) {
  return isAtLeast(version, '26.2');
}

/** Recommended Gradle version for a target MC version. */
export function recommendedGradle(version) {
  return getVersionInfo(version)?.gradle ?? VERSIONS[LATEST_TARGET].gradle;
}

/** Recommended Loom version for a target MC version. */
export function recommendedLoom(version) {
  return getVersionInfo(version)?.loom ?? VERSIONS[LATEST_TARGET].loom;
}

/** Recommended Fabric Loader version for a target MC version. */
export function recommendedLoader(version) {
  return getVersionInfo(version)?.loader ?? VERSIONS[LATEST_TARGET].loader;
}

/** Recommended Fabric API version for a target MC version. */
export function recommendedFabricApi(version) {
  return getVersionInfo(version)?.fabricApi ?? VERSIONS[LATEST_TARGET].fabricApi;
}

/** Recommended Java release for a target MC version. */
export function recommendedJava(version) {
  return getVersionInfo(version)?.java ?? VERSIONS[LATEST_TARGET].java;
}
