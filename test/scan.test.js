import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { scanProject } from '../src/core/scan.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MODERN_FIXTURE = path.join(REPO_ROOT, 'fixtures', 'modern-26.4-mod');
const LEGACY_FIXTURE = path.join(REPO_ROOT, 'fixtures', 'legacy-1.21-mod');

/** Copy a fixture into a fresh temp dir so tests can mutate their own copy. */
function copyFixture(name) {
  const src = path.join(REPO_ROOT, 'fixtures', name);
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'portloop-'));
  fs.cpSync(src, dest, { recursive: true });
  return dest;
}

function makeTempDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portloop-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

function snapshotTree(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) walk(abs);
      else out[path.relative(dir, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
  };
  walk(dir);
  return out;
}

const MINIMAL_MOD_JSON = JSON.stringify(
  {
    schemaVersion: 1,
    id: 'probe-mod',
    version: '1.0.0',
    depends: {
      fabricloader: '>=0.20.1',
      minecraft: '~26.4',
      java: '>=25',
      'fabric-api': '*',
    },
  },
  null,
  2,
);

const MINIMAL_BUILD_GRADLE = `
plugins {
    id 'net.fabricmc.fabric-loom' version "\${loom_version}"
}
dependencies {
    minecraft "com.mojang:minecraft:\${project.minecraft_version}"
    implementation "net.fabricmc:fabric-loader:\${project.loader_version}"
    implementation "net.fabricmc.fabric-api:fabric-api:\${project.fabric_api_version}"
}
tasks.withType(JavaCompile).configureEach {
    it.options.release = 25
}
`;

/* ------------------------------------------------------------------ *
 * Fixtures
 * ------------------------------------------------------------------ */

test('modern fixture scans clean: ok === true and counts.error === 0', () => {
  const result = scanProject(MODERN_FIXTURE);

  assert.equal(result.ok, true);
  assert.equal(result.counts.error, 0);
  assert.equal(result.counts.warn, 0, JSON.stringify(result.issues, null, 2));
  assert.equal(result.counts.info, 0, JSON.stringify(result.issues, null, 2));
  assert.deepEqual(result.issues, []);
  assert.equal(result.target, '26.4');
  assert.equal(result.root, MODERN_FIXTURE);
});

test('modern fixture project summary matches the contract', () => {
  const result = scanProject(MODERN_FIXTURE);

  assert.deepEqual(
    {
      minecraftVersion: result.project.minecraftVersion,
      loaderVersion: result.project.loaderVersion,
      loomVersion: result.project.loomVersion,
      gradleVersion: result.project.gradleVersion,
      mappings: result.project.mappings,
      hasYarn: result.project.hasYarn,
      modId: result.project.modId,
      modVersion: result.project.modVersion,
      javaRelease: result.project.javaRelease,
    },
    {
      minecraftVersion: '26.4.1',
      loaderVersion: '0.20.1',
      loomVersion: '1.19.7',
      gradleVersion: '9.8.0',
      mappings: 'mojmap',
      hasYarn: false,
      modId: 'modern-mod',
      modVersion: '${version}',
      javaRelease: 25,
    },
  );
});

test('legacy fixture fails with errors spread across build, mappings, java and fabric-api', () => {
  const result = scanProject(LEGACY_FIXTURE);

  assert.equal(result.ok, false);
  assert.ok(result.counts.error > 0, 'expected errors');
  assert.ok(result.counts.warn > 0, 'expected warnings');
  assert.equal(
    result.counts.error + result.counts.warn + result.counts.info,
    result.issues.length,
  );

  const categories = new Set(result.issues.map((issue) => issue.category));
  for (const expected of ['build', 'mappings', 'java', 'fabric-api', 'mod-json', 'mixin', 'access-widener']) {
    assert.ok(categories.has(expected), `missing category ${expected}`);
  }
  for (const category of ['build', 'mappings', 'java', 'fabric-api']) {
    const inCategory = result.issues.filter((issue) => issue.category === category);
    assert.ok(
      inCategory.some((issue) => issue.severity === 'error' || issue.severity === 'warn'),
      `expected error/warn in ${category}`,
    );
  }
});

test('legacy fixture: every issue is well-formed (stable id, severity, category, message, suggestion)', () => {
  const result = scanProject(LEGACY_FIXTURE);
  const severities = new Set(['error', 'warn', 'info']);
  const categories = new Set([
    'build', 'mappings', 'fabric-api', 'java', 'mixin', 'access-widener',
    'mod-json', 'render', 'resource', 'unknown',
  ]);

  for (const issue of result.issues) {
    assert.match(issue.id, /^PL\d{3}$/);
    assert.ok(severities.has(issue.severity), `bad severity ${issue.severity}`);
    assert.ok(categories.has(issue.category), `bad category ${issue.category}`);
    assert.equal(typeof issue.message, 'string');
    assert.ok(issue.message.length > 10);
    assert.equal(typeof issue.suggestion, 'string');
    assert.ok(issue.suggestion.length > 0);
    if (issue.file !== undefined) {
      assert.ok(!path.isAbsolute(issue.file), `file must be relative: ${issue.file}`);
      assert.ok(!issue.file.includes('\\'), `file must use forward slashes: ${issue.file}`);
      assert.ok(fs.existsSync(path.join(LEGACY_FIXTURE, issue.file)), `missing file ${issue.file}`);
    }
    if (issue.line !== undefined) {
      assert.ok(Number.isInteger(issue.line) && issue.line >= 1, `bad line ${issue.line}`);
      const text = fs.readFileSync(path.join(LEGACY_FIXTURE, issue.file), 'utf8');
      const lineCount = text.split(/\r?\n/).length;
      assert.ok(issue.line <= lineCount, `line ${issue.line} out of range for ${issue.file}`);
    }
  }
});

test('legacy fixture: each required detector fires with the right id, file and line', () => {
  const result = scanProject(LEGACY_FIXTURE);
  const has = (id, file, line, pattern) => {
    const match = result.issues.find(
      (issue) =>
        issue.id === id &&
        issue.file === file &&
        (line === undefined || issue.line === line) &&
        (pattern === undefined || pattern.test(issue.message)),
    );
    assert.ok(
      match,
      `expected ${id} at ${file}${line ? `:${line}` : ''}${pattern ? ` matching ${pattern}` : ''}; got:\n` +
        result.issues
          .filter((issue) => issue.id === id)
          .map((issue) => `  ${issue.id} ${issue.file}:${issue.line} ${issue.message}`)
          .join('\n'),
    );
    return match;
  };

  // build: legacy Loom plugin id
  has('PL001', 'build.gradle', 2, /fabric-loom/);
  // build: modImplementation / modCompileOnly / modApi
  has('PL006', 'build.gradle', 20, /modImplementation/);
  has('PL006', 'build.gradle', 21, /modImplementation/);
  has('PL006', 'build.gradle', 22, /modCompileOnly/);
  has('PL006', 'build.gradle', 23, /modApi/);
  // build: remapJar
  has('PL007', 'build.gradle', 50, /remapJar/);
  // build: gradle wrapper below recommended
  has('PL004', 'gradle/wrapper/gradle-wrapper.properties', 3, /8\.14/);
  // build: loader below recommended
  has('PL005', 'gradle.properties', 7, /0\.18\.1/);
  // build: loom below recommended
  has('PL018', 'gradle.properties', 8, /1\.19/);
  // mappings: Yarn in build.gradle and gradle.properties
  has('PL002', 'build.gradle', 19, /Yarn/);
  has('PL002', 'gradle.properties', 6, /yarn_mappings/);
  // java: Java 21 vs 25 (options.release, sourceCompatibility, targetCompatibility)
  has('PL003', 'build.gradle', 34, /Java release 21/);
  has('PL003', 'build.gradle', 40, /Java release 21/);
  has('PL003', 'build.gradle', 41, /Java release 21/);
  // fabric-api: old Fabric API class / constant usage
  has('PL010', 'src/main/java/com/example/legacymod/LegacyMod.java', 5, /FabricCreativeInventoryScreen/);
  has('PL010', 'src/main/java/com/example/legacymod/client/LegacyModClient.java', 6, /KeyBindingHelper/);
  has('PL011', 'src/main/java/com/example/legacymod/LegacyMod.java', 22, /END_WORLD_TICK/);
  has('PL011', 'src/main/java/com/example/legacymod/LegacyMod.java', 27, /END_WORLD_TICK/);
  has('PL011', 'src/main/java/com/example/legacymod/client/LegacyModClient.java', 17, /registerKeyBinding/);
  // mappings: Yarn-era vanilla names
  has('PL017', 'src/main/java/com/example/legacymod/LegacyMod.java', 7, /net\.minecraft\.item\.ItemGroup/);
  has('PL017', 'src/main/java/com/example/legacymod/client/LegacyModClient.java', 7, /MinecraftClient/);
  // mod-json: legacy `fabric` mod id and outdated constraints
  has('PL009', 'src/main/resources/fabric.mod.json', 20, /fabric/);
  has('PL015', 'src/main/resources/fabric.mod.json', 18, /1\.21\.11/);
  has('PL016', 'src/main/resources/fabric.mod.json', 17, /0\.18\.1/);
  has('PL019', 'src/main/resources/fabric.mod.json', 19, />=21/);
  // mixin: JAVA_21
  has('PL012', 'src/main/resources/legacy-mod.mixins.json', 4, /JAVA_21/);
  // access widener: named
  has('PL013', 'src/main/resources/legacymod.accesswidener', 1, /named/);
});

test('comments and strings do not hide or invent issues: commented-out legacy code is ignored', () => {
  const dir = makeTempDir({
    'build.gradle': [
      "plugins { id 'net.fabricmc.fabric-loom' version '1.19.7' }",
      'dependencies {',
      '    minecraft "com.mojang:minecraft:${project.minecraft_version}"',
      '    implementation "net.fabricmc:fabric-loader:${project.loader_version}"',
      '    implementation "net.fabricmc.fabric-api:fabric-api:${project.fabric_api_version}"',
      '}',
      '// modImplementation "legacy:thing:1.0"',
      '/* remapJar { archiveClassifier = "" } */',
      'tasks.withType(JavaCompile).configureEach { it.options.release = 25 }',
      '',
    ].join('\n'),
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
    'src/main/java/com/example/probe/Quiet.java': [
      'package com.example.probe;',
      'public class Quiet {',
      '    // ClientTickEvents.END_WORLD_TICK is gone',
      '    /* import net.minecraft.client.MinecraftClient; */',
      '}',
      '',
    ].join('\n'),
  });

  const result = scanProject(dir);
  assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
  assert.equal(result.issues.some((issue) => ['PL001', 'PL006', 'PL007', 'PL010', 'PL011', 'PL017'].includes(issue.id)), false);
});

test('legacy fixture summary reflects Yarn + Java 21', () => {
  const result = scanProject(LEGACY_FIXTURE);

  assert.equal(result.target, '26.4');
  assert.equal(result.project.minecraftVersion, '1.21.11');
  assert.equal(result.project.loaderVersion, '0.18.1');
  assert.equal(result.project.loomVersion, '1.14');
  assert.equal(result.project.gradleVersion, '8.14');
  assert.equal(result.project.mappings, 'yarn');
  assert.equal(result.project.hasYarn, true);
  assert.equal(result.project.modId, 'legacy-mod');
  assert.equal(result.project.javaRelease, 21);
  assert.equal(result.project.modVersion, '${version}');
});

test('scanning is read-only: neither fixture changes on disk', () => {
  const beforeModern = snapshotTree(MODERN_FIXTURE);
  const beforeLegacy = snapshotTree(LEGACY_FIXTURE);

  scanProject(MODERN_FIXTURE);
  scanProject(LEGACY_FIXTURE);
  scanProject(LEGACY_FIXTURE, { target: '26.1' });

  assert.deepEqual(snapshotTree(MODERN_FIXTURE), beforeModern);
  assert.deepEqual(snapshotTree(LEGACY_FIXTURE), beforeLegacy);
});

test('scanning is deterministic and leaves the result sorted', () => {
  const a = scanProject(LEGACY_FIXTURE);
  const b = scanProject(LEGACY_FIXTURE);

  assert.deepEqual(a, b);
  const keys = a.issues.map((issue) => [issue.file ?? '', issue.line ?? 0, issue.id, issue.message]);
  const sorted = [...keys].sort((x, y) => {
    if (x[0] !== y[0]) return x[0] < y[0] ? -1 : 1;
    if (x[1] !== y[1]) return x[1] - y[1];
    if (x[2] !== y[2]) return x[2] < y[2] ? -1 : 1;
    if (x[3] !== y[3]) return x[3] < y[3] ? -1 : 1;
    return 0;
  });
  assert.deepEqual(keys, sorted);
});

/* ------------------------------------------------------------------ *
 * Individual detectors on isolated synthetic projects
 * ------------------------------------------------------------------ */

test('Java release detection accepts `options.release = 25` and JavaVersion.VERSION_25', () => {
  const dir = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
  });

  const result = scanProject(dir);
  assert.equal(result.ok, true);
  assert.equal(result.project.javaRelease, 25);
  assert.equal(result.issues.some((issue) => issue.id === 'PL003'), false);
});

test('Java release: outdated release is flagged, downgraded target accepts lower Java', () => {
  const dir = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE.replace('options.release = 25', 'options.release = 21'),
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
  });

  const flagged = scanProject(dir);
  assert.equal(flagged.ok, false);
  assert.ok(flagged.issues.some((issue) => issue.id === 'PL003' && issue.category === 'java' && issue.line === 11));

  // 1.21.11 expects Java 21: the same build script is fine for that target.
  const downgraded = scanProject(dir, { target: '1.21.11' });
  assert.equal(downgraded.project.javaRelease, 21);
});

test('mixin compatibilityLevel: JAVA_21 is flagged for 26.4, JAVA_25 is accepted', () => {
  const base = {
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
    'src/main/resources/probe-mod.mixins.json': JSON.stringify(
      { required: true, package: 'com.example.probe.mixin', compatibilityLevel: 'JAVA_21', mixins: [] },
      null,
      2,
    ),
  };
  const dir = makeTempDir(base);

  const flagged = scanProject(dir);
  const issue = flagged.issues.find((item) => item.id === 'PL012');
  assert.ok(issue);
  assert.equal(issue.severity, 'error');
  assert.equal(issue.category, 'mixin');
  assert.equal(issue.file, 'src/main/resources/probe-mod.mixins.json');
  assert.equal(issue.line, 4);

  const fixed = makeTempDir({
    ...base,
    'src/main/resources/probe-mod.mixins.json': JSON.stringify(
      { required: true, package: 'com.example.probe.mixin', compatibilityLevel: 'JAVA_25', mixins: [] },
      null,
      2,
    ),
  });
  assert.equal(scanProject(fixed).issues.some((item) => item.id === 'PL012'), false);
});

test('access widener: `named` is flagged for 26.x, `official` is accepted', () => {
  const base = {
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
  };

  const named = makeTempDir({
    ...base,
    'src/main/resources/probe.accesswidener': 'accessWidener v2 named\n',
  });
  const issue = scanProject(named).issues.find((item) => item.id === 'PL013');
  assert.ok(issue);
  assert.equal(issue.category, 'access-widener');
  assert.equal(issue.line, 1);
  assert.equal(issue.file, 'src/main/resources/probe.accesswidener');

  const official = makeTempDir({
    ...base,
    'src/main/resources/probe.accesswidener': 'accessWidener v2 official\n',
  });
  assert.equal(scanProject(official).issues.some((item) => item.id === 'PL013'), false);
});

test('raw OpenGL is flagged only for target >= 26.2 (Blaze3D boundary)', () => {
  const files = {
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
    'src/main/java/com/example/probe/GlProbe.java': [
      'package com.example.probe;',
      'import org.lwjgl.opengl.GL11;',
      'public class GlProbe {',
      '    void draw() {',
      '        GL11.glClear(GL11.GL_COLOR_BUFFER_BIT);',
      '    }',
      '}',
      '',
    ].join('\n'),
  };
  const dir = makeTempDir(files);

  const at264 = scanProject(dir);
  const glIssues = at264.issues.filter((issue) => issue.id === 'PL014');
  assert.ok(glIssues.length >= 1);
  assert.equal(glIssues[0].severity, 'error');
  assert.equal(glIssues[0].category, 'render');
  assert.equal(glIssues[0].file, 'src/main/java/com/example/probe/GlProbe.java');
  assert.ok(glIssues.some((issue) => issue.line === 2), 'import org.lwjgl.opengl should be flagged');
  assert.ok(glIssues.some((issue) => issue.line === 5), 'GL11.glClear should be flagged');

  // 26.1 is still the obfuscated/OpenGL era: no render error.
  const at261 = scanProject(dir, { target: '26.1' });
  assert.equal(at261.issues.some((issue) => issue.id === 'PL014'), false);

  // 26.2 is the Blaze3D boundary: flagged again.
  const at262 = scanProject(dir, { target: '26.2' });
  assert.ok(at262.issues.some((issue) => issue.id === 'PL014'));
});

test('raw OpenGL inside comments or plain GLFW code is not flagged', () => {
  const dir = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
    'src/main/java/com/example/probe/InputProbe.java': [
      'package com.example.probe;',
      'import org.lwjgl.glfw.GLFW;',
      'public class InputProbe {',
      '    // GL11.glClear was removed in 26.2',
      '    /* org.lwjgl.opengl usage removed */',
      '    int key = GLFW.GLFW_KEY_K;',
      '}',
      '',
    ].join('\n'),
  });

  const result = scanProject(dir);
  assert.equal(result.issues.some((issue) => issue.id === 'PL014'), false);
});

test('missing fabric-api dependency is reported when Fabric API is imported; declared dependency passes', () => {
  const withoutFabricApi = `
plugins {
    id 'net.fabricmc.fabric-loom' version "\${loom_version}"
}
dependencies {
    minecraft "com.mojang:minecraft:\${project.minecraft_version}"
    implementation "net.fabricmc:fabric-loader:\${project.loader_version}"
}
tasks.withType(JavaCompile).configureEach {
    it.options.release = 25
}
`;
  const files = {
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
  };

  const withImport = makeTempDir({
    ...files,
    'build.gradle': withoutFabricApi,
    'src/main/java/com/example/probe/Probe.java': [
      'package com.example.probe;',
      'import net.fabricmc.fabric.api.event.lifecycle.v1.ServerTickEvents;',
      'public class Probe {}',
      '',
    ].join('\n'),
  });
  const flagged = scanProject(withImport).issues.find((issue) => issue.id === 'PL008');
  assert.ok(flagged);
  assert.equal(flagged.severity, 'error');
  assert.equal(flagged.category, 'fabric-api');
  assert.equal(flagged.file, 'build.gradle');

  const withDep = makeTempDir({
    ...files,
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'src/main/java/com/example/probe/Probe.java': [
      'package com.example.probe;',
      'import net.fabricmc.fabric.api.event.lifecycle.v1.ServerTickEvents;',
      'public class Probe {}',
      '',
    ].join('\n'),
  });
  assert.equal(scanProject(withDep).issues.some((issue) => issue.id === 'PL008'), false);
});

test('legacy `fabric` mod id dependency is detected and `fabric-api` is not confused with it', () => {
  const dir = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': JSON.stringify(
      {
        schemaVersion: 1,
        id: 'probe-mod',
        version: '1.0.0',
        depends: {
          fabricloader: '>=0.20.1',
          minecraft: '~26.4',
          java: '>=25',
          fabric: '*',
          'fabric-api': '*',
        },
      },
      null,
      2,
    ),
  });

  const result = scanProject(dir);
  const issues = result.issues.filter((issue) => issue.id === 'PL009');
  assert.equal(issues.length, 1);
  assert.equal(issues[0].category, 'mod-json');
  assert.equal(issues[0].file, 'src/main/resources/fabric.mod.json');
  assert.equal(issues[0].line, 9);

  // With only fabric-api present there must be no PL009.
  const clean = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
  });
  assert.equal(scanProject(clean).issues.some((issue) => issue.id === 'PL009'), false);
});

test('minecraft dependency constraint accepts ~26.4 and 26.4.x, rejects 1.21.11 and *', () => {
  const base = {
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
  };
  const modJsonWith = (constraint) =>
    JSON.stringify(
      {
        schemaVersion: 1,
        id: 'probe-mod',
        version: '1.0.0',
        depends: { fabricloader: '>=0.20.1', minecraft: constraint, java: '>=25', 'fabric-api': '*' },
      },
      null,
      2,
    );

  for (const good of ['~26.4', '26.4.x', '>=26.4', '26.4.1', '*']) {
    const dir = makeTempDir({ ...base, 'src/main/resources/fabric.mod.json': modJsonWith(good) });
    assert.equal(
      scanProject(dir).issues.some((issue) => issue.id === 'PL015'),
      false,
      `constraint ${good} should be accepted`,
    );
  }
  for (const bad of ['~1.21.11', '~26.3', '26.3.x', '<26.4', '<=26.3']) {
    const dir = makeTempDir({ ...base, 'src/main/resources/fabric.mod.json': modJsonWith(bad) });
    const issue = scanProject(dir).issues.find((item) => item.id === 'PL015');
    assert.ok(issue, `constraint ${bad} should be flagged`);
    assert.equal(issue.severity, 'error');
    assert.equal(issue.category, 'mod-json');
    assert.equal(issue.message.includes(bad.replace(/\s+/g, ' ')), true);
  }
});

test('fabricloader constraint below recommended is a warning; at/above recommended passes', () => {
  const base = {
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
  };
  const modJsonWith = (constraint) =>
    JSON.stringify(
      {
        schemaVersion: 1,
        id: 'probe-mod',
        version: '1.0.0',
        depends: { fabricloader: constraint, minecraft: '~26.4', java: '>=25', 'fabric-api': '*' },
      },
      null,
      2,
    );

  const low = makeTempDir({ ...base, 'src/main/resources/fabric.mod.json': modJsonWith('>=0.18.1') });
  const issue = scanProject(low).issues.find((item) => item.id === 'PL016');
  assert.ok(issue);
  assert.equal(issue.severity, 'warn');
  assert.equal(issue.category, 'mod-json');
  assert.equal(issue.line, 6);

  for (const good of ['>=0.20.1', '>=0.21.0', '*']) {
    const dir = makeTempDir({ ...base, 'src/main/resources/fabric.mod.json': modJsonWith(good) });
    assert.equal(
      scanProject(dir).issues.some((item) => item.id === 'PL016'),
      false,
      `fabricloader ${good} should be accepted`,
    );
  }
});

test('old Fabric API member/class usage: renamed members detected generically, modern names pass', () => {
  const dir = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
    'src/main/java/com/example/probe/OldNames.java': [
      'package com.example.probe;',
      'import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents;',
      'public class OldNames {',
      '    void init() {',
      '        ClientTickEvents.END_WORLD_TICK.register(c -> {});',
      '    }',
      '}',
      '',
    ].join('\n'),
  });
  const flagged = scanProject(dir);
  const member = flagged.issues.find((issue) => issue.id === 'PL011');
  assert.ok(member);
  assert.equal(member.file, 'src/main/java/com/example/probe/OldNames.java');
  assert.equal(member.line, 5);
  assert.match(member.suggestion, /END_LEVEL_TICK/);

  const modern = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
    'src/main/java/com/example/probe/NewNames.java': [
      'package com.example.probe;',
      'import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents;',
      'public class NewNames {',
      '    void init() {',
      '        ClientTickEvents.END_LEVEL_TICK.register(c -> {});',
      '    }',
      '}',
      '',
    ].join('\n'),
  });
  const clean = scanProject(modern);
  assert.equal(clean.issues.some((issue) => issue.id === 'PL010' || issue.id === 'PL011'), false);
});

test('FabricRecipeManager (old and new name at once) is not flagged as stale', () => {
  const dir = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
    'src/main/java/com/example/probe/RecipeProbe.java': [
      'package com.example.probe;',
      'import net.fabricmc.fabric.api.recipe.v1.FabricRecipeManager;',
      'public class RecipeProbe { FabricRecipeManager manager; }',
      '',
    ].join('\n'),
  });
  const result = scanProject(dir);
  assert.equal(result.issues.some((issue) => issue.id === 'PL010'), false);
});

test('legacy Loom plugin id variants are all flagged (fabric-loom, fabric-loom-remap, apply plugin, kts)', () => {
  const variants = [
    "plugins { id 'fabric-loom' version '1.14' }",
    "plugins { id 'net.fabricmc.fabric-loom-remap' version '1.14' }",
    "apply plugin: 'fabric-loom'",
    'plugins { id("fabric-loom") version "1.14" }',
  ];
  for (const variant of variants) {
    const dir = makeTempDir({
      'build.gradle': variant,
      'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.14.10\n',
      'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
    });
    const issue = scanProject(dir).issues.find((item) => item.id === 'PL001');
    assert.ok(issue, `expected PL001 for: ${variant}`);
    assert.equal(issue.file, 'build.gradle');
    assert.equal(issue.line, 1);
  }

  // The modern plugin id must not be flagged.
  const ok = makeTempDir({
    'build.gradle': "plugins { id 'net.fabricmc.fabric-loom' version '1.19.7' }",
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
  });
  assert.equal(scanProject(ok).issues.some((item) => item.id === 'PL001'), false);
});

test('a non-mod directory yields a single unknown-category error instead of throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portloop-'));
  const result = scanProject(dir);

  assert.equal(result.ok, false);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].id, 'PL021');
  assert.equal(result.issues[0].category, 'unknown');
  assert.equal(result.project.minecraftVersion, null);
  assert.equal(result.project.modId, null);
});

test('missing fabric.mod.json is a warning, invalid JSON is an error with a line', () => {
  const base = {
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
  };

  const missing = makeTempDir(base);
  const missingResult = scanProject(missing);
  const warn = missingResult.issues.find((item) => item.id === 'PL020');
  assert.ok(warn);
  assert.equal(warn.severity, 'warn');
  assert.equal(warn.category, 'mod-json');
  assert.equal(missingResult.ok, true);

  const invalid = makeTempDir({
    ...base,
    'src/main/resources/fabric.mod.json': '{\n  "id": "probe-mod",\n  oops\n}\n',
  });
  const invalidResult = scanProject(invalid);
  const error = invalidResult.issues.find((item) => item.id === 'PL020');
  assert.ok(error);
  assert.equal(error.severity, 'error');
  assert.equal(error.file, 'src/main/resources/fabric.mod.json');
  assert.equal(invalidResult.ok, false);
});

test('missing Gradle wrapper is informational, not an error', () => {
  const dir = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE,
    'gradle.properties': 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n',
    'src/main/resources/fabric.mod.json': MINIMAL_MOD_JSON,
  });
  const result = scanProject(dir);
  const info = result.issues.find((item) => item.id === 'PL022');
  assert.ok(info);
  assert.equal(info.severity, 'info');
  assert.equal(info.category, 'build');
  assert.equal(result.counts.error, 0);
  assert.equal(result.ok, true);
});

test('target option drives the checks: a migrated project scanned for 26.2 accepts Loom 1.17.21', () => {
  const dir = makeTempDir({
    'build.gradle': MINIMAL_BUILD_GRADLE.replace('options.release = 25', 'options.release = 25').replace("version \"\${loom_version}\"", 'version "1.17.21"'),
    'gradle.properties': 'minecraft_version=26.2\nloader_version=0.19.3\nloom_version=1.17.21\nfabric_api_version=0.161.2+26.2\n',
    'gradle/wrapper/gradle-wrapper.properties': 'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.5.1-bin.zip\n',
    'src/main/resources/fabric.mod.json': JSON.stringify(
      {
        schemaVersion: 1,
        id: 'probe-mod',
        version: '1.0.0',
        depends: { fabricloader: '>=0.19.3', minecraft: '~26.2', java: '>=25', 'fabric-api': '*' },
      },
      null,
      2,
    ),
  });

  const result = scanProject(dir, { target: '26.2' });
  assert.equal(result.target, '26.2');
  assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
  assert.equal(result.issues.length, 0, JSON.stringify(result.issues, null, 2));
});

test('a copied legacy project can be mutated to pass cleanly (migration smoke check)', () => {
  const dir = copyFixture('legacy-1.21-mod');
  // Simulate the migrate result at a coarse level: swap build files, metadata,
  // mixin, access widener and sources for the modern fixture equivalents.
  fs.cpSync(path.join(MODERN_FIXTURE, 'build.gradle'), path.join(dir, 'build.gradle'));
  fs.cpSync(
    path.join(MODERN_FIXTURE, 'src', 'main', 'resources', 'fabric.mod.json'),
    path.join(dir, 'src', 'main', 'resources', 'fabric.mod.json'),
  );
  fs.writeFileSync(path.join(dir, 'gradle.properties'), 'minecraft_version=26.4\nloader_version=0.20.1\nloom_version=1.19.7\nfabric_api_version=0.170.1+26.4.1\n', 'utf8');
  fs.writeFileSync(
    path.join(dir, 'gradle', 'wrapper', 'gradle-wrapper.properties'),
    'distributionUrl=https\\://services.gradle.org/distributions/gradle-9.8.0-bin.zip\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'main', 'resources', 'legacy-mod.mixins.json'),
    JSON.stringify({ required: true, package: 'com.example.legacymod.mixin', compatibilityLevel: 'JAVA_25', mixins: [] }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'main', 'resources', 'legacymod.accesswidener'),
    'accessWidener v2 official\n',
    'utf8',
  );
  fs.rmSync(path.join(dir, 'src', 'main', 'java', 'com', 'example', 'legacymod'), { recursive: true, force: true });
  fs.cpSync(
    path.join(MODERN_FIXTURE, 'src', 'main', 'java'),
    path.join(dir, 'src', 'main', 'java'),
    { recursive: true },
  );

  const result = scanProject(dir);
  assert.equal(result.ok, true, JSON.stringify(result.issues, null, 2));
  assert.equal(result.issues.length, 0, JSON.stringify(result.issues, null, 2));
});
