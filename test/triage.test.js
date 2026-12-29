import test from 'node:test';
import assert from 'node:assert/strict';
import { triageOutput } from '../src/core/triage.js';

// Realistic Gradle/javac output samples built from the ARCH.md contract keywords.

const COMPILE_SAMPLE = `
> Task :compileJava
C:\\work\\legacy-mod\\src\\main\\java\\com\\example\\legacymod\\LegacyMod.java:12: error: cannot find symbol
    private static final MinecraftClient CLIENT = MinecraftClient.getInstance();
                         ^
  symbol:   class MinecraftClient
  location: class com.example.legacymod.LegacyMod
C:\\work\\legacy-mod\\src\\main\\java\\com\\example\\legacymod\\LegacyMod.java:18: error: package net.minecraft.client does not exist
import net.minecraft.client.MinecraftClient;
                            ^
2 errors

> Task :compileJava FAILED

FAILURE: Build failed with an exception.

* What went wrong:
Execution failed for task ':compileJava'.
> Compilation failed; see the compiler error output for details.
`;

const DEPENDENCY_SAMPLE = `
FAILURE: Build failed with an exception.

* What went wrong:
Could not resolve all files for configuration ':compileClasspath'.
   > Could not resolve net.fabricmc.fabric-api:fabric-api:0.141.3+1.21.11.
     Required by:
         project :legacy-mod
      > Could not find net.fabricmc.fabric-api:fabric-api:0.141.3+1.21.11.
        Searched in the following locations:
          - https://maven.fabricmc.net/net/fabricmc/fabric-api/fabric-api/0.141.3+1.21.11/fabric-api-0.141.3+1.21.11.pom
      > No matching variant of net.fabricmc.fabric-loom:1.14 was found.
`;

const MIXIN_SAMPLE = `
> Task :compileJava
[ExampleMixin] java.lang.RuntimeException: Mixin apply failed legacy-mod.mixins.json:ExampleMixin from mod legacy-mod -> net.minecraft.class_123: net.minecraft.class_456
org.spongepowered.asm.mixin.injection.throwables.InvalidInjectionException: Critical injection failure: @Inject annotation on onTick could not find any targets matching 'tick' in net.minecraft.class_123
	at org.spongepowered.asm.mixin.injection.invoke.Injector.find(Injector.java:123)
> Task :compileJava FAILED

FAILURE: Build failed with an exception.

* What went wrong:
Mixin apply failed
`;

const JAVA_VERSION_SAMPLE = `
FAILURE: Build failed with an exception.

* What went wrong:
Could not execute Gradle build: Unsupported class file major version 69

* Try:
> Run with --stacktrace option to get the stack trace.

> Task :compileJava FAILED
error: invalid source release: 25
`;

const NETWORK_SAMPLE = `
> Task :downloadMaven
FAILURE: Build failed with an exception.

* What went wrong:
Could not resolve com.example:missing:1.0.
> Could not GET 'https://maven.fabricmc.net/...'.
   > java.net.UnknownHostException: maven.fabricmc.net
> Connection timed out: connect
`;

const TEST_SAMPLE = `
> Task :test FAILED

com.example.legacymod.LegacyModTest > testTick() FAILED
    java.lang.AssertionError at LegacyModTest.java:23

3 tests completed, 1 failed

> Task :runGameTest
GameTest example:test_smoke failed
There were failing tests. See the report at: file:///C:/work/legacy-mod/build/reports/tests/test/index.html
`;

const UNKNOWN_SAMPLE = `
FAILURE: Build failed with an exception.

* What went wrong:
Execution failed for task ':compileJava'.
> Some completely unexpected failure happened.

* Try:
> Run with --stacktrace option to get the stack trace.
`;

test('compile: missing symbol and package errors are classified as compile with javac locations', () => {
  const result = triageOutput(COMPILE_SAMPLE, '');
  assert.equal(result.category, 'compile');
  assert.match(result.summary, /cannot find symbol/);
  assert.ok(Array.isArray(result.hints) && result.hints.length > 0);
  assert.equal(result.locations.length, 2);
  assert.deepEqual(result.locations[0], {
    file: 'C:\\work\\legacy-mod\\src\\main\\java\\com\\example\\legacymod\\LegacyMod.java',
    line: 12,
    message: 'error: cannot find symbol',
  });
  assert.equal(result.locations[1].line, 18);
  assert.match(result.locations[1].message, /package net\.minecraft\.client does not exist/);
  assert.match(result.summary, /2 locations/);
});

test('compile: bracket javac format path/File.java:[12,34] is parsed', () => {
  const stderr = 'src/main/java/com/example/Foo.java:[12,34] error: cannot find symbol\n';
  const result = triageOutput('', stderr);
  assert.equal(result.category, 'compile');
  assert.deepEqual(result.locations, [
    { file: 'src/main/java/com/example/Foo.java', line: 12, message: 'error: cannot find symbol' },
  ]);
});

test('compile: command-line javac output (colon format) is parsed', () => {
  const stdout = 'src/main/java/com/example/Bar.java:7: error: package does not exist\n';
  const result = triageOutput(stdout, '');
  assert.equal(result.category, 'compile');
  assert.deepEqual(result.locations, [
    { file: 'src/main/java/com/example/Bar.java', line: 7, message: 'error: package does not exist' },
  ]);
});

test('dependency: Could not resolve / Could not find / No matching variant', () => {
  const result = triageOutput('', DEPENDENCY_SAMPLE);
  assert.equal(result.category, 'dependency');
  assert.match(result.summary, /Could not resolve/);
  assert.ok(result.hints.length > 0);
  assert.deepEqual(result.locations, []);

  assert.equal(triageOutput('Could not find net.fabricmc:fabric-loader:0.20.1', '').category, 'dependency');
  assert.equal(triageOutput('No matching variant of com.example:foo:1.0 was found', '').category, 'dependency');
});

test('mixin: Mixin apply failed and InvalidInjectionException', () => {
  const result = triageOutput(MIXIN_SAMPLE, '');
  assert.equal(result.category, 'mixin');
  assert.match(result.summary, /Mixin apply failed/);
  assert.ok(result.hints.some((hint) => /@Mixin|@Inject|target/i.test(hint)));
  assert.deepEqual(result.locations, []);

  const injection = triageOutput('', 'org.spongepowered.asm.mixin.injection.throwables.InvalidInjectionException: boom');
  assert.equal(injection.category, 'mixin');
});

test('java-version: unsupported class file major version and invalid source release', () => {
  const classFile = triageOutput('', 'Unsupported class file major version 69');
  assert.equal(classFile.category, 'java-version');
  assert.match(classFile.summary, /major version 69/);
  assert.ok(classFile.hints.some((hint) => /Java 25|JDK/.test(hint)));

  const release = triageOutput('error: invalid source release: 25', '');
  assert.equal(release.category, 'java-version');

  const toolchain = triageOutput('', 'No matching toolchains found for requested specification: {languageVersion=25}');
  assert.equal(toolchain.category, 'java-version');
});

test('network: UnknownHostException and Connection timed out', () => {
  const dns = triageOutput('', 'java.net.UnknownHostException: maven.fabricmc.net');
  assert.equal(dns.category, 'network');
  assert.match(dns.summary, /UnknownHostException/);

  const timeout = triageOutput('Could not GET https://maven.fabricmc.net/x\nConnection timed out: connect', '');
  assert.equal(timeout.category, 'network');

  const refused = triageOutput('java.net.ConnectException: Connection refused', '');
  assert.equal(refused.category, 'network');
});

test('network: Gradle wrapper distribution download failures are network, not dependency', () => {
  const wrapperFailure = [
    'Downloading https://services.gradle.org/distributions/gradle-9.8.0-bin.zip',
    'Exception in thread "main" java.io.IOException: Server returned HTTP response code: 503 for URL: https://services.gradle.org/distributions/gradle-9.8.0-bin.zip',
    '\tat java.base/sun.net.www.protocol.http.HttpURLConnection.getInputStream0(HttpURLConnection.java:2013)',
    '\tat org.gradle.wrapper.Download.downloadInternal(Download.java:66)',
  ].join('\n');

  const result = triageOutput(wrapperFailure, '');
  assert.equal(result.category, 'network');
  assert.match(result.summary, /Server returned HTTP response code: 503/);
  assert.ok(result.hints.some((hint) => /wrapper|distribution/i.test(hint)));

  assert.equal(
    triageOutput('Downloading https://services.gradle.org/distributions/gradle-9.8.0-bin.zip\nConnection timed out: connect', '').category,
    'network',
  );
  assert.equal(
    triageOutput('Could not download Gradle distribution: connect timed out', '').category,
    'network',
  );
  assert.equal(
    triageOutput('Error downloading https://services.gradle.org/distributions/gradle-9.8.0-bin.zip', '').category,
    'network',
  );
  assert.equal(
    triageOutput('Exception in thread "main" java.io.IOException: Connection reset', '').category,
    'network',
  );
});

test('dependency: Could not download a project artifact is still dependency', () => {
  const result = triageOutput('Could not download fabric-api-0.170.1+26.4.1.jar (net.fabricmc.fabric-api:fabric-api:0.170.1+26.4.1)', '');
  assert.equal(result.category, 'dependency');
});

test('test: FAILED test task and failing tests summary', () => {
  const task = triageOutput('', '> Task :test FAILED\nFAILURE: Build failed with an exception.');
  assert.equal(task.category, 'test');

  const sample = triageOutput(TEST_SAMPLE, '');
  assert.equal(sample.category, 'test');
  assert.match(sample.summary, /FAILED|failing tests/);

  const gameTest = triageOutput('> Task :runGameTest FAILED\n', '');
  assert.equal(gameTest.category, 'test');
});

test('unknown: unrecognized output falls back to unknown with hints', () => {
  const result = triageOutput(UNKNOWN_SAMPLE, '');
  assert.equal(result.category, 'unknown');
  assert.match(result.summary, /unexpected failure happened/);
  assert.ok(result.hints.length > 0);
  assert.deepEqual(result.locations, []);

  const empty = triageOutput('', '');
  assert.equal(empty.category, 'unknown');
  assert.match(empty.summary, /no recognizable error output/);
  assert.ok(empty.hints.length > 0);
  assert.deepEqual(empty.locations, []);
});

test('priority: java-version beats dependency, mixin, compile, network and test', () => {
  const combined = [
    'Unsupported class file major version 69',
    'Could not resolve net.fabricmc:fabric-loader:0.20.1',
    'Mixin apply failed x.mixins.json:Foo',
    'Foo.java:12: error: cannot find symbol',
    'java.net.UnknownHostException: maven.fabricmc.net',
    '> Task :test FAILED',
  ].join('\n');
  assert.equal(triageOutput(combined, '').category, 'java-version');
});

test('priority: dependency beats mixin, compile, network and test', () => {
  const combined = [
    'Could not find net.fabricmc.fabric-api:fabric-api:0.170.1+26.4.1',
    'Mixin apply failed x.mixins.json:Foo',
    'Foo.java:12: error: cannot find symbol',
    'java.net.UnknownHostException: maven.fabricmc.net',
    '> Task :test FAILED',
  ].join('\n');
  assert.equal(triageOutput(combined, '').category, 'dependency');
});

test('priority: mixin beats compile, network and test', () => {
  const combined = [
    'InvalidInjectionException: could not find target',
    'Foo.java:12: error: cannot find symbol',
    'Connection timed out: connect',
    '> Task :test FAILED',
  ].join('\n');
  assert.equal(triageOutput(combined, '').category, 'mixin');
});

test('priority: compile beats network and test', () => {
  const combined = [
    'Foo.java:12: error: cannot find symbol',
    'Connection timed out: connect',
    '> Task :test FAILED',
  ].join('\n');
  assert.equal(triageOutput(combined, '').category, 'compile');
});

test('priority: network beats test', () => {
  const combined = ['java.net.UnknownHostException: maven.fabricmc.net', '> Task :test FAILED'].join('\n');
  assert.equal(triageOutput(combined, '').category, 'network');
});

test('priority: dependency beats compile so bogus missing symbols do not mask resolution errors', () => {
  const combined = [
    'Could not resolve all files for configuration :compileClasspath',
    'Foo.java:12: error: package net.minecraft.client does not exist',
  ].join('\n');
  assert.equal(triageOutput(combined, '').category, 'dependency');
});

test('stdout and stderr are combined and ANSI codes are stripped', () => {
  const stdout = '\u001b[31mFAILURE: Build failed with an exception.\u001b[0m\n';
  const stderr = '\u001b[1mC:\\proj\\src\\Foo.java:5: error: cannot find symbol\u001b[0m\n';
  const result = triageOutput(stdout, stderr);
  assert.equal(result.category, 'compile');
  assert.equal(result.locations.length, 1);
  assert.equal(result.locations[0].file, 'C:\\proj\\src\\Foo.java');
  assert.equal(result.locations[0].line, 5);
  assert.ok(!result.summary.includes('\u001b['));
});

test('Buffer and null inputs are accepted', () => {
  const fromBuffers = triageOutput(Buffer.from('could not resolve foo'), Buffer.from(''));
  assert.equal(fromBuffers.category, 'dependency');
  assert.equal(triageOutput(null, undefined).category, 'unknown');
});

test('javac locations are deduplicated and stack frames are not treated as errors', () => {
  const stdout = [
    'Foo.java:12: error: cannot find symbol',
    'Foo.java:12: error: cannot find symbol',
    '\tat com.example.Foo.run(Foo.java:12)',
  ].join('\n');
  const result = triageOutput(stdout, '');
  assert.equal(result.locations.length, 1);
  assert.equal(result.locations[0].message, 'error: cannot find symbol');
});

test('every classification returns the full triage shape', () => {
  for (const output of [
    COMPILE_SAMPLE,
    DEPENDENCY_SAMPLE,
    MIXIN_SAMPLE,
    JAVA_VERSION_SAMPLE,
    NETWORK_SAMPLE,
    TEST_SAMPLE,
    UNKNOWN_SAMPLE,
  ]) {
    const result = triageOutput(output, '');
    assert.deepEqual(Object.keys(result).sort(), ['category', 'hints', 'locations', 'summary']);
    assert.equal(typeof result.summary, 'string');
    assert.ok(result.summary.length > 0);
    assert.ok(Array.isArray(result.hints) && result.hints.length > 0);
    assert.ok(result.hints.every((hint) => typeof hint === 'string'));
    assert.ok(Array.isArray(result.locations));
    for (const location of result.locations) {
      assert.equal(typeof location.file, 'string');
      assert.equal(typeof location.line, 'number');
      assert.equal(typeof location.message, 'string');
    }
  }
});
