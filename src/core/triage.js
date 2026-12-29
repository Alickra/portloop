/**
 * Failure triage for Gradle build / test output (Agent C).
 *
 * `triageOutput(stdout, stderr)` classifies a failed Gradle invocation into one
 * of seven categories, builds a short summary + hints, and extracts javac
 * source locations (`path/File.java:[12,34]` or `path/File.java:12: ...`).
 *
 * Category priority (first category with at least one matching keyword wins):
 *
 *   java-version > dependency > mixin > compile > network > test > unknown
 *
 * Rationale for the order:
 *  - java-version is a toolchain/JDK setup problem: if the JVM cannot run the
 *    build, every later symptom (missing symbols, failing tests) is noise.
 *  - dependency comes next: unresolved artifacts cascade into bogus compile
 *    errors ("cannot find symbol" / "package ... does not exist") that vanish
 *    once the dependency/version is fixed.
 *  - mixin failures are emitted by Loom's annotation processor during
 *    compileJava, so they must win over the generic compile bucket.
 *  - compile covers real javac errors in the mod sources.
 *  - network covers infrastructure failures (DNS, timeouts, HTTP 5xx) that are
 *    not already dependency-resolution failures.
 *  - test is used only when a test / game-test task failed.
 *  - unknown is the fallback for anything unrecognized.
 */

/** Strip ANSI CSI escape sequences (colour, cursor movement, resets). */
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/**
 * javac / Gradle source location:
 *   C:\proj\src\main\java\Foo.java:12: error: cannot find symbol
 *   src/main/java/Foo.java:[12,34] error: cannot find symbol
 *   src/main/java/Foo.java:12: cannot find symbol
 * Groups: 1=file, 2=line (bracket form), 3=line (colon form), 4=message.
 * A colon is required after the line number in the colon form so Java stack
 * frames such as `at Foo.bar(Foo.java:12)` are not picked up as javac errors.
 */
const LOCATION_RE =
  /(?:^|[\s'"(])((?:[A-Za-z]:)?[^:\r\n]*?\.java):(?:\[(\d+)(?:,\s*\d+)?\]:?|(\d+):)[ \t]*(.*)$/;

/**
 * Rules in priority order (see the module header). Patterns inside one
 * category are also ordered: earlier patterns are more specific and produce
 * better summary evidence. All patterns are tested line by line against
 * trimmed, ANSI-free lines.
 */
const RULES = [
  {
    category: 'java-version',
    patterns: [
      /Unsupported class file major version/i,
      /UnsupportedClassVersionError/i,
      /invalid (?:source|target) release/i,
      /release version \d+ not supported/i,
      /No matching toolchains? found/i,
      /Cannot find a Java installation/i,
      /class file has wrong version/i,
      /requires JVM \d+/i,
    ],
  },
  {
    category: 'dependency',
    patterns: [
      /Could not resolve\b/i,
      // "Could not find <module>" is a dependency error, while "could not find
      // any targets matching ..." / "could not find target/method/class" are
      // emitted by Mixin/ASM/Java and must not land here.
      /Could not find\s+(?!any\b|target|method|class)[\w.'"-]/i,
      /No matching variant\b/i,
      // A failed Gradle *distribution* download is a wrapper/network problem
      // (handled by the network rules below), not a project dependency error.
      /Could not download\s+(?!Gradle\b|the Gradle\b)/i,
      /Cannot resolve external dependency/i,
      /No cached version of .* available for offline mode/i,
    ],
  },
  {
    category: 'mixin',
    patterns: [
      /Mixin apply failed/i,
      /InvalidInjectionException/i,
      /InvalidMixinException/i,
      /MixinTransformerError/i,
      /Critical injection failure/i,
    ],
  },
  {
    category: 'compile',
    patterns: [
      /cannot find symbol/i,
      /package\s+[\w.$*]+\s+does not exist/i,
      /error:\s*incompatible types/i,
      /\b\.java:\[?\d+(?:,\s*\d+)?\]?:?\s*error:/i,
      /^error:/i,
      /Compilation failed/i,
      />\s*Task\s+\S*compile\S*\s+FAILED\b/i,
      // Only a compile task failure WITH an actual compiler diagnostic counts as
      // compile; otherwise a dependency/mixin failure that happened to stop in
      // :compileJava would be misclassified here.
      /(?:cannot find symbol|does not exist|Compilation failed)/,
    ],
  },
  {
    category: 'network',
    patterns: [
      /UnknownHostException/i,
      /Connection timed out/i,
      /Connect timed out/i,
      /Connection refused/i,
      /ConnectException/i,
      /SocketTimeoutException/i,
      /Read timed out/i,
      /Network is unreachable/i,
      /No route to host/i,
      /Temporary failure in name resolution/i,
      /Received status code 5\d\d/i,
      /Could not (?:GET|HEAD) 'https?:\/\//i,
      /PKIX path building failed/i,
      /SSLHandshakeException/i,
      // Gradle wrapper distribution download failures: the wrapper prints
      // "Downloading https://services.gradle.org/distributions/gradle-X-bin.zip"
      // and then dies with an HTTP status / IOException.
      /Server returned HTTP response code: \d{3} for URL:/i,
      /Error downloading https?:\/\/services\.gradle\.org\/distributions/i,
      /Failed to (?:download|fetch|install) (?:the )?Gradle distribution/i,
      /Could not (?:download|install) (?:the )?Gradle distribution/i,
      /IOException:[^\n]*services\.gradle\.org/i,
      /gradle-wrapper\.jar[^\n]*(?:IOException|failed|error)/i,
      /Connection reset/i,
      /SocketException/i,
    ],
  },
  {
    category: 'test',
    patterns: [
      /There were failing tests/i,
      /^\S.*\s>\s.*\bFAILED\b/i,
      /\b\d+\s+tests?\s+completed,\s*\d+\s+failed\b/i,
      /\bGameTests?\b.*\bfailed\b/i,
      />\s*Task\s+\S*(?:test|gametest)\s+FAILED\b/i,
      /Execution failed for task\s+'[^']*(?:test|gametest)'/i,
      /\b(?:test|GameTest|runGameTest|runGametest)\b[^\n]*\bFAILED\b/i,
      /^\S*\b(?:test|gametest)\b.*\bFAILED\b/i,
    ],
  },
];

const CATEGORY_LABELS = {
  'java-version': 'Java version mismatch',
  dependency: 'Dependency resolution failed',
  mixin: 'Mixin error',
  compile: 'Java compilation failed',
  network: 'Network error',
  test: 'Test failure',
  unknown: 'Gradle build failed',
};

const HINTS = {
  'java-version': [
    'Use a JDK that matches the project Java target (Java 25 for Minecraft 26.x) and point JAVA_HOME / Gradle toolchains at it.',
    'Check `java -version`, `org.gradle.java.home` in gradle.properties and any Java toolchain settings; Gradle itself must run on a supported JVM.',
    '`Unsupported class file major version` means a plugin or dependency was compiled for a newer Java than the JDK running Gradle.',
  ],
  dependency: [
    'Check that the failing coordinates and versions exist in the configured repositories (maven.fabricmc.net, mavenCentral).',
    'Run `portloop migrate` so loader, Loom, Fabric API and Minecraft versions match the target release.',
    'Check network/proxy access to the repositories, or retry with a warm Gradle cache (`--offline`).',
  ],
  mixin: [
    'Open the first `Mixin apply failed` / `InvalidInjectionException` block: it names the mixin class and the target member that no longer matches.',
    'Update `@Mixin` targets, method names/descriptors and `@Inject` / `@Redirect` selectors for the target Minecraft classes.',
    'Verify the mixin config uses `compatibilityLevel: JAVA_25` for 26.x targets and that Loom uses the modern `net.fabricmc.fabric-loom` plugin.',
  ],
  compile: [
    'Fix the reported Java compiler errors first, starting with the extracted locations (missing imports, renamed or removed symbols).',
    'Run `portloop migrate` to apply the known Fabric API 26.1 renames, then update remaining Yarn-era or vanilla APIs manually.',
    'Run `portloop scan` to list legacy APIs that were not migrated automatically.',
  ],
  network: [
    'Check connectivity, proxy settings and DNS; maven.fabricmc.net, plugins.gradle.org and services.gradle.org must be reachable.',
    'Retry the command: DNS and connection failures are often transient.',
    'If the Gradle wrapper could not download its distribution, install Gradle manually (or pre-seed ~/.gradle/wrapper/dists) and re-run `portloop verify --skip-build` first.',
    'If dependencies and the Gradle distribution are already cached, retry with Gradle `--offline`.',
  ],
  test: [
    'Inspect the failing test or game test output above for the first assertion failure or crash report.',
    'Re-run the single failing test for details: `gradlew test --tests <ClassName> --info` or `gradlew runGameTest --info`.',
    'If the test crashes inside Minecraft/Fabric Loader, fix the runtime or mixin error in the stack trace first.',
  ],
  unknown: [
    'Inspect `outputTail` for the first `FAILED` task or exception; the build stopped before emitting a recognized error.',
    'Re-run `portloop verify` with a larger timeout and Gradle `--stacktrace` / `--info` for more detail.',
    'Make sure the project has a valid Gradle wrapper and that `<gradlew> build` runs outside PortLoop.',
  ],
};

/** Normalize any output value to a string with LF newlines and no ANSI codes. */
function normalizeOutput(value) {
  if (value == null) return '';
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value);
  return text.replace(ANSI_RE, '').replace(/\r\n?/g, '\n');
}

function clipLine(line, max = 240) {
  const compact = line.replace(/\s+/g, ' ').trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}\u2026` : compact;
}

/**
 * Return the clipped evidence line for the first matching pattern (patterns are
 * checked in order, each across all lines), or '' when nothing matches.
 */
function findEvidence(lines, patterns) {
  for (const pattern of patterns) {
    for (const line of lines) {
      if (pattern.test(line)) return clipLine(line);
    }
  }
  return '';
}

const UNKNOWN_NOISE = [
  /^BUILD FAILED\b/i,
  /^BUILD SUCCESSFUL\b/i,
  /^FAILURE:\s*Build failed/i,
  /^\* What went wrong:/i,
  /^\* Try:/i,
  /^\* Exception is:/i,
  /^> Task :/i,
  /^> Run with/i,
  /^> Get more help/i,
  /^Execution failed for task\s+'/i,
];

function findUnknownEvidence(lines) {
  const isNoise = (line) => UNKNOWN_NOISE.some((re) => re.test(line));
  for (const line of lines) {
    if (isNoise(line)) continue;
    if (/(?:error|exception|caused by|failed|cannot|unable|timeout|timed out)/i.test(line)) {
      return clipLine(line);
    }
  }
  for (const line of lines) {
    if (!isNoise(line)) return clipLine(line);
  }
  return '';
}

/**
 * Extract javac locations from normalized, trimmed, non-empty lines.
 * @param {string[]} lines
 * @param {number} [max]
 */
function extractLocations(lines, max = 100) {
  const locations = [];
  const seen = new Set();
  for (const line of lines) {
    const match = LOCATION_RE.exec(line);
    if (!match) continue;
    const file = match[1].trim();
    const lineNo = Number.parseInt(match[2] ?? match[3] ?? '', 10);
    if (!file || !Number.isFinite(lineNo) || lineNo <= 0) continue;
    const message = (match[4] ?? '').replace(/\s+/g, ' ').trim();
    const key = `${file}\u0000${lineNo}\u0000${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    locations.push({ file, line: lineNo, message });
    if (locations.length >= max) break;
  }
  return locations;
}

function buildSummary(category, evidence, locations) {
  const label = CATEGORY_LABELS[category];
  if (!evidence) {
    return category === 'unknown'
      ? `${label}: no recognizable error output.`
      : `${label}.`;
  }
  let summary = `${label}: ${evidence}`;
  if (category === 'compile' && locations.length > 0) {
    summary += ` (${locations.length} location${locations.length === 1 ? '' : 's'})`;
  }
  return summary;
}

/**
 * @typedef {Object} TriageLocation
 * @property {string} file
 * @property {number} line
 * @property {string} message
 *
 * @typedef {Object} TriageResult
 * @property {'compile'|'dependency'|'mixin'|'java-version'|'network'|'test'|'unknown'} category
 * @property {string} summary
 * @property {string[]} hints
 * @property {TriageLocation[]} locations
 */

/**
 * Classify failed Gradle output.
 *
 * @param {string|Buffer|null|undefined} stdout
 * @param {string|Buffer|null|undefined} stderr
 * @returns {TriageResult}
 */
export function triageOutput(stdout, stderr) {
  const out = normalizeOutput(stdout);
  const err = normalizeOutput(stderr);
  const combined = [out, err].filter((part) => part.length > 0).join('\n');
  const lines = combined
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let category = 'unknown';
  let evidence = '';
  for (const rule of RULES) {
    const hit = findEvidence(lines, rule.patterns);
    if (hit) {
      category = rule.category;
      evidence = hit;
      break;
    }
  }
  if (category === 'unknown') {
    evidence = findUnknownEvidence(lines);
  }

  const locations = extractLocations(lines);
  return {
    category,
    summary: buildSummary(category, evidence, locations),
    hints: [...HINTS[category]],
    locations,
  };
}
