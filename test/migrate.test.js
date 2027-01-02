import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { migrateProject } from '../src/core/migrate.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LEGACY = path.join(ROOT, 'fixtures', 'legacy-1.21-mod');
const MODERN = path.join(ROOT, 'fixtures', 'modern-26.4-mod');

const ALLOWED_KINDS = new Set([
  'build',
  'properties',
  'wrapper',
  'mod-json',
  'mixin',
  'access-widener',
  'java',
  'manual',
]);

/** Copy a fixture to a fresh temp dir (never touch fixtures/ in place). */
function copyFixture(src) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portloop-'));
  fs.cpSync(src, tmp, { recursive: true });
  return tmp;
}

async function withFixture(src, fn) {
  const tmp = copyFixture(src);
  try {
    return await fn(tmp);
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}

function walkFiles(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, base, out);
    else if (entry.isFile()) out.push(path.relative(base, abs).split(path.sep).join('/'));
  }
  return out.sort();
}

function snapshotTree(dir) {
  const snap = {};
  for (const rel of walkFiles(dir)) snap[rel] = fs.readFileSync(path.join(dir, rel), 'utf8');
  return snap;
}

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');

function assertChangeShape(result) {
  assert.ok(Array.isArray(result.changes), 'changes must be an array');
  assert.ok(Array.isArray(result.filesChanged), 'filesChanged must be an array');
  assert.ok(Array.isArray(result.manual), 'manual must be an array');
  for (const c of result.changes) {
    assert.equal(typeof c.file, 'string');
    assert.ok(c.file.length > 0, 'change.file must be non-empty');
    assert.ok(!path.isAbsolute(c.file), `change.file must be relative: ${c.file}`);
    assert.ok(!c.file.includes('\\'), `change.file must use forward slashes: ${c.file}`);
    assert.ok(ALLOWED_KINDS.has(c.kind), `unexpected change kind: ${c.kind}`);
    assert.equal(typeof c.description, 'string');
    assert.ok(c.description.length > 0, 'change.description must be non-empty');
    assert.equal(typeof c.applied, 'boolean');
    if (c.line !== undefined) {
      assert.equal(typeof c.line, 'number');
      assert.ok(c.line >= 1, 'change.line must be >= 1');
    }
  }
  for (const m of result.manual) {
    assert.equal(typeof m.file, 'string');
    assert.ok(m.file.length > 0);
    assert.ok(!path.isAbsolute(m.file), `manual.file must be relative: ${m.file}`);
    assert.equal(typeof m.reason, 'string');
    assert.ok(m.reason.length > 0, 'manual.reason must be non-empty');
    if (m.line !== undefined) {
      assert.equal(typeof m.line, 'number');
      assert.ok(m.line >= 1, 'manual.line must be >= 1');
    }
  }
  for (const f of result.filesChanged) {
    assert.ok(!path.isAbsolute(f), `filesChanged must be relative: ${f}`);
  }
}

/* ------------------------------------------------------------------ */
/* dryRun / write:false                                                */
/* ------------------------------------------------------------------ */

test('dryRun computes changes but never writes files', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const before = snapshotTree(tmp);
    const res = await migrateProject(tmp, { target: '26.4', dryRun: true });

    assert.equal(res.ok, true);
    assert.equal(res.target, '26.4');
    assert.equal(res.root, path.resolve(tmp));
    assert.ok(res.changes.length > 0, 'dry run should plan changes');
    assert.ok(res.changes.some((c) => c.kind === 'build'));
    assert.ok(res.changes.some((c) => c.kind === 'properties'));
    assert.ok(res.changes.some((c) => c.kind === 'java'));
    assert.ok(res.changes.some((c) => c.kind === 'mod-json'));
    assert.ok(res.changes.some((c) => c.kind === 'mixin'));
    assert.ok(res.changes.some((c) => c.kind === 'access-widener'));
    assert.ok(res.changes.some((c) => c.kind === 'wrapper'));
    assert.ok(res.changes.every((c) => c.applied === false), 'dry run changes must be unapplied');
    assert.deepEqual(res.filesChanged, []);
    assertChangeShape(res);

    // No byte may differ, no temp files left over.
    assert.deepEqual(snapshotTree(tmp), before);
  });
});

test('write:false behaves like dryRun', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const before = snapshotTree(tmp);
    const res = await migrateProject(tmp, { target: '26.4', write: false });

    assert.equal(res.ok, true);
    assert.ok(res.changes.length > 0);
    assert.ok(res.changes.every((c) => c.applied === false));
    assert.deepEqual(res.filesChanged, []);
    assert.deepEqual(snapshotTree(tmp), before);
  });
});

/* ------------------------------------------------------------------ */
/* Full migration of the legacy 1.21 fixture                           */
/* ------------------------------------------------------------------ */

test('migrates legacy 1.21 mod to 26.4: build, properties, wrapper, metadata, mixins, access widener', async () => {
  await withFixture(LEGACY, async (tmp) => {
    // The fixture itself must stay untouched by the migration.
    const fixtureBefore = snapshotTree(LEGACY);

    const res = await migrateProject(tmp, { target: '26.4' });
    assert.equal(res.ok, true);
    assert.equal(res.target, '26.4');
    assert.equal(res.root, path.resolve(tmp));
    assertChangeShape(res);
    assert.ok(res.changes.length > 0);
    assert.ok(res.changes.every((c) => c.applied === true), 'write run should mark changes applied');

    const relativeFiles = res.filesChanged.slice().sort();
    assert.deepEqual(
      relativeFiles,
      [
        'build.gradle',
        'gradle.properties',
        'gradle/wrapper/gradle-wrapper.properties',
        'src/main/java/com/example/legacymod/LegacyMod.java',
        'src/main/java/com/example/legacymod/client/LegacyModClient.java',
        'src/main/java/com/example/legacymod/mixin/client/ExampleClientMixin.java',
        'src/main/resources/fabric.mod.json',
        'src/main/resources/legacy-mod.mixins.json',
        'src/main/resources/legacymod.accesswidener',
      ].sort(),
    );

    // build.gradle
    const build = read(tmp, 'build.gradle');
    assert.match(build, /id 'net\.fabricmc\.fabric-loom' version "\$\{loom_version\}"/);
    assert.doesNotMatch(build, /id 'fabric-loom'/);
    assert.doesNotMatch(build, /\bmodImplementation\b/);
    assert.doesNotMatch(build, /\bmodCompileOnly\b/);
    assert.doesNotMatch(build, /\bmodApi\b/);
    assert.doesNotMatch(build, /net\.fabricmc:yarn/);
    assert.doesNotMatch(build, /\bmappings\s+["']/);
    assert.doesNotMatch(build, /\bremapJar\b/);
    assert.match(build, /implementation "net\.fabricmc:fabric-loader:\$\{project\.loader_version\}"/);
    assert.match(build, /implementation "net\.fabricmc\.fabric-api:fabric-api:\$\{project\.fabric_version\}"/);
    assert.match(build, /compileOnly "net\.fabricmc\.fabric-api:fabric-api:/);
    assert.match(build, /api "com\.terraformersmc:modmenu:11\.0\.3"/);
    assert.match(build, /it\.options\.release = 25/);
    assert.match(build, /sourceCompatibility = JavaVersion\.VERSION_25/);
    assert.match(build, /targetCompatibility = JavaVersion\.VERSION_25/);
    assert.doesNotMatch(build, /VERSION_21/);
    assert.doesNotMatch(build, /release = 21/);
    assert.match(build, /\r?\njar \{\r?\n\s+archiveClassifier = ""/);
    // untouched parts
    assert.match(build, /id 'maven-publish'/);
    assert.match(build, /minecraft "com\.mojang:minecraft:\$\{project\.minecraft_version\}"/);

    // gradle.properties
    const props = read(tmp, 'gradle.properties');
    assert.match(props, /^minecraft_version=26\.4$/m);
    assert.match(props, /^loader_version=0\.20\.1$/m);
    assert.match(props, /^loom_version=1\.19\.7$/m);
    assert.match(props, /^fabric_version=0\.170\.1\+26\.4\.1$/m);
    assert.doesNotMatch(props, /yarn_mappings/);
    // Comments are preserved; only real property lines must be free of the old version.
    const propLines = props.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#') && !l.trim().startsWith('!'));
    assert.ok(!propLines.some((l) => l.includes('1.21.11')), 'no active property should keep 1.21.11');
    assert.match(props, /^# Gradle properties for the example 1\.21\.11 Fabric mod$/m);
    assert.match(props, /^mod_version=1\.0\.0$/m);

    // gradle-wrapper.properties
    const wrapper = read(tmp, 'gradle/wrapper/gradle-wrapper.properties');
    assert.match(wrapper, /gradle-9\.8\.0-bin\.zip/);
    assert.doesNotMatch(wrapper, /gradle-8\.14/);

    // fabric.mod.json
    const mod = JSON.parse(read(tmp, 'src/main/resources/fabric.mod.json'));
    assert.equal(mod.id, 'legacy-mod');
    assert.equal(mod.depends.fabric, undefined);
    assert.equal(mod.depends['fabric-api'], '*');
    assert.equal(mod.depends.java, '>=25');
    assert.equal(mod.depends.minecraft, '~26.4');
    assert.equal(mod.depends.fabricloader, '>=0.20.1');
    assert.deepEqual(mod.entrypoints.main, ['com.example.legacymod.LegacyMod']);
    assert.deepEqual(mod.mixins, ['legacy-mod.mixins.json']);
    assert.equal(mod.accessWidener, 'legacymod.accesswidener');

    // mixins json
    const mixins = JSON.parse(read(tmp, 'src/main/resources/legacy-mod.mixins.json'));
    assert.equal(mixins.compatibilityLevel, 'JAVA_25');
    assert.equal(mixins.package, 'com.example.legacymod.mixin');
    assert.deepEqual(mixins.mixins, ['ExampleMixin']);

    // access widener
    const aw = read(tmp, 'src/main/resources/legacymod.accesswidener');
    assert.equal(aw.split(/\r?\n/)[0], 'accessWidener v2 official');
    assert.equal(aw.split(/\r?\n/).length >= 2, true);
    assert.match(aw, /accessible method net\/minecraft\/client\/MinecraftClient getWindow/);

    // No atomic-write temp files left behind.
    const leftovers = walkFiles(tmp).filter((f) => f.includes('.portloop-') || f.endsWith('.tmp'));
    assert.deepEqual(leftovers, []);

    // Fixture was not modified.
    assert.deepEqual(snapshotTree(LEGACY), fixtureBefore);
  });
});

test('renames Fabric API classes/constants conservatively in Java sources', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const res = await migrateProject(tmp, { target: '26.4' });
    assert.equal(res.ok, true);

    const main = read(tmp, 'src/main/java/com/example/legacymod/LegacyMod.java');
    const client = read(tmp, 'src/main/java/com/example/legacymod/client/LegacyModClient.java');

    // Fabric API 26.1 renames applied.
    assert.match(main, /ClientTickEvents\.END_LEVEL_TICK\.register/);
    assert.match(main, /ServerTickEvents\.END_LEVEL_TICK\.register/);
    assert.doesNotMatch(main, /END_WORLD_TICK/);
    assert.match(main, /FabricCreativeModeInventoryScreen\.getInstance\(\)/);
    assert.match(main, /import net\.fabricmc\.fabric\.api\.client\.creativetab\.v1\.FabricCreativeModeInventoryScreen;/);
    assert.doesNotMatch(main, /FabricCreativeInventoryScreen/);
    assert.match(main, /import net\.fabricmc\.fabric\.api\.client\.event\.lifecycle\.v1\.ClientTickEvents;/);
    assert.match(main, /import net\.fabricmc\.fabric\.api\.event\.lifecycle\.v1\.ServerTickEvents;/);

    assert.match(client, /import net\.fabricmc\.fabric\.api\.client\.keymapping\.v1\.KeyMappingHelper;/);
    assert.match(client, /KeyMappingHelper\.registerKeyMapping\(new KeyMapping\(/);
    assert.doesNotMatch(client, /KeyBindingHelper/);
    assert.doesNotMatch(client, /registerKeyBinding/);
    assert.match(client, /ClientTickEvents\.END_CLIENT_TICK\.register/);

    // Yarn-era vanilla classes are renamed to Mojang-mapped 26.x names
    // (imports, fully-qualified names, and import-bound simple names).
    assert.match(main, /import net\.minecraft\.world\.item\.CreativeModeTab;/);
    assert.match(main, /import net\.minecraft\.resources\.Identifier;/);
    assert.match(main, /import net\.minecraft\.server\.level\.ServerLevel;/);
    assert.match(main, /ServerTickEvents\.END_LEVEL_TICK\.register\(\(ServerLevel world\)/);
    assert.match(main, /CreativeModeTab createGroup\(\)/);
    assert.match(main, /net\.minecraft\.network\.chat\.Component\.literal\("Legacy"\)/);
    assert.match(main, /new Identifier\(MOD_ID, "init"\)/);
    assert.doesNotMatch(main, /net\.minecraft\.(?:text\.Text|item\.ItemGroup|server\.world\.ServerWorld|util\.Identifier)/);
    assert.match(client, /import net\.minecraft\.client\.Minecraft;/);
    assert.match(client, /import net\.minecraft\.client\.KeyMapping;/);
    assert.match(client, /import com\.mojang\.blaze3d\.platform\.InputConstants;/);
    assert.match(client, /Minecraft mc = Minecraft\.getInstance\(\)/);
    assert.doesNotMatch(client, /MinecraftClient|KeyBinding|InputUtil/);

    // Member-level Yarn APIs have no class-table proof and stay manual.
    assert.match(main, /world\.getRegistryKey\(\)/);

    // Java comments survive untouched.
    assert.match(main, /\/\/ Old Yarn-era Fabric API lifecycle names \(renamed in 26\.1\)\./);
    assert.match(client, /import org\.lwjgl\.glfw\.GLFW;/);
  });
});

test('manual checklist lists the left-over member work, not auto-renamed classes', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const res = await migrateProject(tmp, { target: '26.4' });
    assert.equal(res.ok, true);
    assert.ok(res.manual.length > 0);
    assertChangeShape(res);

    const blob = res.manual.map((m) => `${m.file}:${m.line ?? ''} ${m.reason}`).join('\n');
    assert.ok(blob.includes('world.getRegistryKey()'), 'manual checklist should mention world.getRegistryKey()');
    for (const gone of [
      'MinecraftClient',
      'ItemGroup',
      'Identifier',
      'ServerWorld',
      'Text',
      'KeyBinding',
      'InputUtil',
      'MinecraftServer',
    ]) {
      assert.ok(!blob.includes(gone), `manual checklist should not mention auto-renamed/unchanged ${gone}`);
    }

    // Successfully renamed Fabric API symbols must NOT appear in manual.
    for (const okay of ['END_WORLD_TICK', 'KeyBindingHelper', 'registerKeyBinding', 'FabricCreativeInventoryScreen']) {
      assert.ok(!blob.includes(okay), `manual checklist should not list auto-migrated ${okay}`);
    }

    // Every manual item points at a real file in the project.
    for (const item of res.manual) {
      assert.ok(fs.existsSync(path.join(tmp, item.file)), `manual file should exist: ${item.file}`);
    }

    const legacyManual = res.manual.find((m) => m.reason.includes('getRegistryKey'));
    assert.ok(legacyManual);
    assert.equal(typeof legacyManual.line, 'number');
    assert.match(legacyManual.file, /^src\/main\/java\//);
  });
});

test('Yarn vanilla renames are import-bound and skip ambiguous simple names', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const dir = path.join(tmp, 'src/main/java/com/example/legacymod');
    fs.writeFileSync(
      path.join(dir, 'PlainNames.java'),
      [
        'package com.example.legacymod;',
        '',
        '// A user class sharing a Yarn-era simple name must not be renamed.',
        'public class PlainNames {',
        '    static class Screen {}',
        '    void f() { Screen s = new Screen(); }',
        '}',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      path.join(dir, 'Collision.java'),
      [
        'package com.example.legacymod;',
        '',
        'import net.minecraft.client.MinecraftClient;',
        'import net.minecraft.client.Minecraft;',
        '',
        'public class Collision {',
        '    void f() { MinecraftClient c = MinecraftClient.getInstance(); }',
        '}',
        '',
      ].join('\n'),
    );

    const res = await migrateProject(tmp, { target: '26.4' });
    assert.equal(res.ok, true);
    const plain = read(tmp, 'src/main/java/com/example/legacymod/PlainNames.java');
    assert.match(plain, /class Screen \{\}/);
    assert.match(plain, /Screen s = new Screen\(\)/);

    const collision = read(tmp, 'src/main/java/com/example/legacymod/Collision.java');
    assert.match(collision, /import net\.minecraft\.client\.MinecraftClient;/);
    assert.match(collision, /MinecraftClient c = MinecraftClient\.getInstance\(\)/);
    const blob = res.manual.map((m) => m.reason).join('\n');
    assert.match(blob, /MinecraftClient maps to net\.minecraft\.client\.Minecraft, but Minecraft is already bound/);
  });
});

/* ------------------------------------------------------------------ */
/* Idempotency                                                         */
/* ------------------------------------------------------------------ */

test('second run on a migrated project yields zero applied changes', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const first = await migrateProject(tmp, { target: '26.4' });
    assert.equal(first.ok, true);
    assert.ok(first.changes.length > 0);
    const afterFirst = snapshotTree(tmp);

    const second = await migrateProject(tmp, { target: '26.4' });
    assert.equal(second.ok, true);
    assert.equal(second.changes.length, 0, 'second run must not plan any changes');
    assert.equal(second.changes.filter((c) => c.applied).length, 0);
    assert.deepEqual(second.filesChanged, []);
    assertChangeShape(second);
    // Manual guidance is informational and remains available.
    assert.ok(second.manual.length > 0);
    // No file was rewritten.
    assert.deepEqual(snapshotTree(tmp), afterFirst);

    // A third run as dry run is also empty.
    const third = await migrateProject(tmp, { target: '26.4', dryRun: true });
    assert.equal(third.changes.length, 0);
  });
});

test('modern 26.4 fixture is already migrated: zero changes', async () => {
  await withFixture(MODERN, async (tmp) => {
    const before = snapshotTree(tmp);
    const res = await migrateProject(tmp, { target: '26.4' });
    assert.equal(res.ok, true);
    assert.equal(res.changes.length, 0);
    assert.deepEqual(res.filesChanged, []);
    assert.deepEqual(snapshotTree(tmp), before);
  });
});

/* ------------------------------------------------------------------ */
/* Comments, alternate keys, alternate targets, manual edge cases      */
/* ------------------------------------------------------------------ */

test('leaves comments and string literals untouched in build.gradle', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const original = [
      '// modImplementation "net.fabricmc.fabric-api:fabric-api:${project.fabric_version}"',
      '/* remapJar { id "fabric-loom" } */',
      '// yarn_mappings=old',
      '',
    ].join('\n');
    fs.appendFileSync(path.join(tmp, 'build.gradle'), `\n${original}`);

    const res = await migrateProject(tmp, { target: '26.4' });
    assert.equal(res.ok, true);
    const migrated = read(tmp, 'build.gradle');
    assert.ok(migrated.endsWith(original), 'commented legacy snippets must stay verbatim');
    // Real code was still migrated.
    assert.doesNotMatch(migrated.split('// modImplementation')[0], /\bmodImplementation\b/);
  });
});

test('keeps the fabric API key name the project used (fabric_api_version)', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const propsFile = path.join(tmp, 'gradle.properties');
    fs.writeFileSync(
      propsFile,
      fs.readFileSync(propsFile, 'utf8').replace(/^fabric_version=/m, 'fabric_api_version='),
    );
    const buildFile = path.join(tmp, 'build.gradle');
    fs.writeFileSync(
      buildFile,
      fs.readFileSync(buildFile, 'utf8').replace(/project\.fabric_version/g, 'project.fabric_api_version'),
    );

    const res = await migrateProject(tmp, { target: '26.4' });
    assert.equal(res.ok, true);
    const props = read(tmp, 'gradle.properties');
    assert.match(props, /^fabric_api_version=0\.170\.1\+26\.4\.1$/m);
    assert.doesNotMatch(props, /^fabric_version=/m);
  });
});

test('depends.fabric becomes depends["fabric-api"] keeping the declared value', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const modFile = path.join(tmp, 'src/main/resources/fabric.mod.json');
    const mod = JSON.parse(fs.readFileSync(modFile, 'utf8'));
    delete mod.depends['fabric-api'];
    mod.depends.fabric = '^1.2.3';
    fs.writeFileSync(modFile, `${JSON.stringify(mod, null, 2)}\n`);

    const res = await migrateProject(tmp, { target: '26.4' });
    assert.equal(res.ok, true);
    const out = JSON.parse(fs.readFileSync(modFile, 'utf8'));
    assert.equal(out.depends.fabric, undefined);
    assert.equal(out.depends['fabric-api'], '^1.2.3');
    assert.equal(out.depends.minecraft, '~26.4');
    assert.equal(out.depends.java, '>=25');
    assert.equal(out.depends.fabricloader, '>=0.20.1');
  });
});

test('targets other than 26.4 use that version KB row', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const res = await migrateProject(tmp, { target: '26.2' });
    assert.equal(res.ok, true);
    assert.equal(res.target, '26.2');

    const props = read(tmp, 'gradle.properties');
    assert.match(props, /^minecraft_version=26\.2$/m);
    assert.match(props, /^loader_version=0\.19\.3$/m);
    assert.match(props, /^loom_version=1\.17\.21$/m);
    assert.match(props, /^fabric_version=0\.161\.2\+26\.2$/m);
    assert.match(read(tmp, 'gradle/wrapper/gradle-wrapper.properties'), /gradle-9\.5\.1-bin\.zip/);

    const mod = JSON.parse(read(tmp, 'src/main/resources/fabric.mod.json'));
    assert.equal(mod.depends.minecraft, '~26.2');
    assert.equal(mod.depends.fabricloader, '>=0.19.3');
    assert.equal(mod.depends.java, '>=25');
  });
});

test('reports raw OpenGL, removed Fabric API modules and HudRenderCallback in manual for 26.2+', async () => {
  await withFixture(LEGACY, async (tmp) => {
    // Add a source file exercising the manual-only cases.
    const glFile = path.join(tmp, 'src/main/java/com/example/legacymod/GlStuff.java');
    fs.writeFileSync(
      glFile,
      [
        'package com.example.legacymod;',
        '',
        'import net.fabricmc.fabric.api.client.rendering.v1.HudRenderCallback;',
        'import org.lwjgl.opengl.GL11;',
        '',
        'public class GlStuff {',
        '    void draw() {',
        '        GL11.glClear(0);',
        '        org.lwjgl.opengl.GL20.glUseProgram(0);',
        '        HudRenderCallback.EVENT.register(null);',
        '    }',
        '}',
        '',
      ].join('\n'),
    );
    // And a removed Fabric API module in build.gradle.
    fs.appendFileSync(
      path.join(tmp, 'build.gradle'),
      '\ndependencies {\n    modImplementation "net.fabricmc.fabric-api:fabric-convention-tags-v1:1.0.0"\n    implementation "net.fabricmc.fabric-api:fabric-loot-api-v2:1.0.0"\n}\n',
    );

    const res = await migrateProject(tmp, { target: '26.4' });
    assert.equal(res.ok, true);
    const blob = res.manual.map((m) => m.reason).join('\n');
    assert.match(blob, /GL11/);
    assert.match(blob, /org\.lwjgl\.opengl/);
    assert.match(blob, /HudRenderCallback/);
    assert.match(blob, /fabric-convention-tags-v1/);
    assert.match(blob, /fabric-loot-api-v2/);
    // The source itself is not rewritten for these.
    const gl = fs.readFileSync(glFile, 'utf8');
    assert.match(gl, /GL11\.glClear\(0\)/);
    assert.match(gl, /HudRenderCallback\.EVENT\.register/);

    // On 26.1 raw OpenGL was still fine and must not be reported.
    const tmp261 = copyFixture(LEGACY);
    try {
      fs.writeFileSync(
        path.join(tmp261, 'src/main/java/com/example/legacymod/GlStuff.java'),
        'package com.example.legacymod;\nimport org.lwjgl.opengl.GL11;\nclass GlStuff { void draw() { GL11.glClear(0); } }\n',
      );
      const res261 = await migrateProject(tmp261, { target: '26.1' });
      assert.equal(res261.ok, true);
      const blob261 = res261.manual.map((m) => m.reason).join('\n');
      assert.doesNotMatch(blob261, /GL11|org\.lwjgl\.opengl/);
    } finally {
      fs.rmSync(tmp261, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* Error handling                                                      */
/* ------------------------------------------------------------------ */

test('unknown target returns ok:false and writes nothing', async () => {
  await withFixture(LEGACY, async (tmp) => {
    const before = snapshotTree(tmp);
    const res = await migrateProject(tmp, { target: '99.9' });
    assert.equal(res.ok, false);
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.includes('99.9'));
    assert.deepEqual(res.changes, []);
    assert.deepEqual(res.filesChanged, []);
    assert.deepEqual(snapshotTree(tmp), before);
  });
});

test('missing project directory returns ok:false instead of throwing', async () => {
  const missing = path.join(os.tmpdir(), `portloop-missing-${process.pid}-${Date.now()}`);
  const res = await migrateProject(missing, { target: '26.4' });
  assert.equal(res.ok, false);
  assert.equal(typeof res.error, 'string');
  assert.equal(res.root, path.resolve(missing));
});
