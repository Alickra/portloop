# PortLoop architecture & module contract (v0.1)

Node >= 20, ESM, **zero runtime dependencies**. Tests use `node --test test/`.

## Existing foundation (do not modify)
- `src/core/versions.js` — version KB: `LATEST_TARGET`, `VERSIONS`, `VERSION_ORDER`, `resolveVersion`, `compareVersions`, `isAtLeast`, `requiresMojangMappings`, `requiresBlaze3d`, `recommendedLoom/Gradle/Loader/FabricApi/Java`, `getVersionInfo`.
- `src/core/project.js` — `loadProject(root)` → `{ root, files, gradleFiles, sourceFiles, resourceFiles, mixinFiles, accessWideners, hasGradlew, minecraft:{version,source}, loader:{version,source}, loom:{id,version,legacyPlugin,source}, mappings:{mappings,yarnVersion,source}, gradle:{version,file,source}, modJson:{file,json}|null }`; helpers `walk`, `readText`, `tryReadText`, `exists`, `parseProperties`, `readMinecraftVersion`, `readLoaderVersion`, `readLoom`, `readMappings`, `readGradleWrapper`, `readModJson`, `isFabricModProject`.
- `src/core/vanilla-renames.js` — `YARN_VANILLA_CLASS_RENAMES`: the shared 33-entry Yarn-era vanilla class table (`[oldFqn, newFqn]`) used by scan (PL017) and migrate.
- `src/data/fabric-api-26.1-renames.json` — `{ classRenames:[{old:"net.fabricmc....", new:"..."}], memberRenames:[{class:"...", members:[{old,new}]}] }` (140 class renames + 139 member renames from the official 26.1 porting guide, retrieved 2026-12-29).
- `fixtures/legacy-1.21-mod` — 1.21.11 + Yarn + legacy Loom `fabric-loom` + modImplementation/remapJar + Java 21 + `fabric` dep + `named` access widener + old Fabric API names.
- `fixtures/modern-26.4-mod` — already migrated 26.4 reference (must scan clean).

**Never write into `fixtures/`** — tests copy a fixture to `fs.mkdtempSync(path.join(os.tmpdir(),'portloop-'))` first.

## File ownership
| Owner | Files |
|---|---|
| Agent A | `src/core/migrate.js`, `test/migrate.test.js` |
| Agent B | `src/core/scan.js`, `src/core/report.js`, `test/scan.test.js`, `test/report.test.js` |
| Agent C | `src/core/verify.js`, `src/core/triage.js`, `test/verify.test.js`, `test/triage.test.js` |
| Agent D | `src/cli.js`, `bin/portloop.js`, `src/mcp/server.js`, `test/cli.test.js`, `test/mcp.test.js` |
| Lead | everything else (`README.md`, `LICENSE`, `package.json`, `src/index.js`, integration tests) |

## Contracts

### migrate.js (Agent A)
```js
export async function migrateProject(root, { target = '26.4', dryRun = false, write = true } = {})
```
Returns `{ ok:boolean, root, target, changes:[{ file:string(relative), kind:'build'|'properties'|'wrapper'|'mod-json'|'mixin'|'access-widener'|'java'|'manual', description:string, applied:boolean, line?:number }], filesChanged:string[], manual:[{file,line?,reason}] }`.

Rules (evidence-based, from Fabric 26.1/26.2 porting docs):
1. `build.gradle(.kts)`: `id 'fabric-loom'` / `net.fabricmc.fabric-loom-remap` → `id 'net.fabricmc.fabric-loom'`; delete `mappings "net.fabricmc:yarn:..."` / `mappings project.yarn_mappings` lines; `modImplementation`→`implementation`, `modCompileOnly`→`compileOnly`, `modApi`→`api`, `modLocalRuntime`→`localRuntime`, `modRuntimeOnly`→`runtimeOnly`; `remapJar`→`jar`; `options.release = 21`→`25`; `JavaVersion.VERSION_21`→`VERSION_25`; leave comments intact.
2. `gradle.properties`: `minecraft_version`→target, `loader_version`→recommendedLoader(target), `loom_version`→recommendedLoom(target), remove `yarn_mappings` line, `fabric_version`/`fabric_api_version`→recommendedFabricApi(target) (keep the key name the project used).
3. `gradle/wrapper/gradle-wrapper.properties`: `distributionUrl` → `gradle-<recommendedGradle(target)>-bin.zip`.
4. `fabric.mod.json`: `depends.fabric` → `depends["fabric-api"]` (keep value or `"*"`); `depends.java` `>=21` → `>=25`; `depends.minecraft` constraint → `~<target>` (e.g. `~26.4`, accept `26.4.1`); `fabricloader` constraint → `>=recommendedLoader(target)`.
5. `*.mixins.json`: `compatibilityLevel: "JAVA_21"` → `"JAVA_25"` (for target >= 26.1).
6. `*.accesswidener`: first line `accessWidener v2 named` → `official` (keep version).
7. Java sources: apply `classRenames` (import FQN + simple name where safe), and `memberRenames` for unambiguous constants/methods tied to a known owning class (e.g. `ClientTickEvents.END_WORLD_TICK`→`.END_LEVEL_TICK`, `ServerTickEvents.END_WORLD_TICK`→`.END_LEVEL_TICK`, `KeyBindingHelper`→`KeyMappingHelper`, `registerKeyBinding`→`registerKeyMapping`, `ClientCommandManager`→`ClientCommands`). Do NOT blindly rename common words (`world`, `getWorld`, `renderLayer`). Anything unsafe → `manual`.
8. Yarn-era vanilla classes from `src/core/vanilla-renames.js` are auto-renamed only when safe: imports and fully-qualified names directly; simple names only when the file imports the old class and the new simple name is not already bound by another import or a local type. A collision is left untouched and reported in `manual`. Push to `manual`: Yarn-era vanilla member names (`world.getRegistryKey()`, `mc.world`), class uses under wildcard/static imports, raw OpenGL usage (`GL11.` / `org.lwjgl.opengl`) when target >= 26.2 (migrate to Blaze3D), removed Fabric API modules (`fabric-convention-tags-v1`, `fabric-loot-api-v2`, `HudRenderCallback`).
9. `dryRun: true` or `write: false` → compute but write nothing. Atomic writes (tmp + rename), skip no-op files. Idempotent: second run on migrated project yields zero applied changes.

### scan.js (Agent B)
```js
export function scanProject(root, { target = '26.4' } = {})
```
Returns `{ root, target, project:{minecraftVersion, loaderVersion, loomVersion, gradleVersion, mappings, hasYarn, modId, modVersion, javaRelease}, issues:[{ id, severity:'error'|'warn'|'info', category:'build'|'mappings'|'fabric-api'|'java'|'mixin'|'access-widener'|'mod-json'|'render'|'resource'|'unknown', message, file?, line?, suggestion? }], counts:{error,warn,info}, ok:boolean }`. Read-only.
Must detect at least: legacy Loom plugin id; Yarn mappings; Java 21 vs 25; gradle wrapper below recommended; loader below recommended; `modImplementation`/`remapJar`; missing fabric-api dependency; `fabric` mod id dep; old Fabric API class/constant usage (use renames dataset); mixins `JAVA_21`; access widener `named`; raw OpenGL for target>=26.2; outdated `minecraft` dependency constraint; `fabricloader` constraint below recommended.
Modern fixture → `ok:true, counts.error===0`. Legacy fixture → multiple errors in build/mappings/java.
Stable issue ids like `PL001`… (table in code comment).

### report.js (Agent B)
```js
export function renderReport(scan, migration = null) → string (Markdown)
```
Sections: title + date + target; TL;DR (counts, ready or not); project table (MC/Loader/Loom/Gradle/Java/Mappings/mod id); issues grouped by severity with file:line, why, fix; if migration supplied: changes table + manual checklist; "Next steps" with exact `portloop migrate`/`portloop verify` commands. Deterministic except date. Escape pipes in tables.

### verify.js + triage.js (Agent C)
```js
export async function verifyProject(root, { target = '26.4', timeoutMs = 600000, skipBuild = false, runGametest = false, gradleCommand = null, spawnImpl = null } = {})
```
Steps: (1) `detect`: find `gradlew.bat`/`gradlew` or `gradle` on PATH; none → `{ok:false, steps:[{name:'detect',ok:false,...}], triage:{category:'no-gradle',...}}`. (2) `build`: run `<gradlew> build --no-daemon --console=plain` (Windows `gradlew.bat`; `spawn` shell:false, cwd). Capture stdout/stderr, duration. (3) if `runGametest`: run `runGameTest --no-daemon`. Returns `{ ok, target, root, steps:[{name, ok, command, exitCode, durationMs, outputTail}], triage: triageOutput(...) | null }`. `skipBuild:true` → only detect. `spawnImpl` injectable for tests.
`triageOutput(stdout, stderr)` → `{ category:'compile'|'dependency'|'mixin'|'java-version'|'network'|'test'|'unknown', summary, hints:[string], locations:[{file,line,message}] }`. Rules: `error: cannot find symbol` / `package ... does not exist` → compile; `Could not resolve` / `Could not find` / `No matching variant` → dependency; `Mixin apply failed` / `InvalidInjectionException` → mixin; `Unsupported class file major version` / `invalid source release` → java-version; `UnknownHostException` / `Connection timed out` → network; `FAILED` test task → test. Extract javac locations `path/File.java:[12,34]`.

### cli.js + bin/portloop.js + mcp/server.js (Agent D)
`bin/portloop.js`: `#!/usr/bin/env node`, `import { main } from '../src/cli.js'; process.exitCode = await main(process.argv.slice(2));`
Commands:
- `portloop scan <dir> [--target 26.4] [--json]`
- `portloop migrate <dir> [--target 26.4] [--dry-run] [--json]`
- `portloop verify <dir> [--target 26.4] [--timeout <sec>] [--skip-build] [--run-gametest] [--json]`
- `portloop report <dir> [--target 26.4] [--out <file>] [--json]`
- `portloop mcp` — start stdio MCP server
- `portloop --help`, `--version`
Exit codes: 0 success, 1 scan errors / verify failure, 2 usage error. `--json` → pure JSON stdout. Lazy `await import('./core/scan.js')` inside handlers.
`mcp/server.js`:
```js
export function createMcpServer({ handlers } = {}) → { handleMessage(msg) → Promise<object|null>, start(stdin, stdout) }
export async function startMcpServer()
```
Newline-delimited JSON-RPC 2.0 over stdio. Methods: `initialize` → `{protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities:{tools:{}}, serverInfo:{name:'portloop', version:'0.1.0'}}`; `notifications/initialized` → no response; `tools/list` → 4 tools: `portloop_scan`, `portloop_migrate` (+`dryRun`), `portloop_verify`, `portloop_report`, each `inputSchema {type:'object', properties:{path:{type:'string'}, target:{type:'string'}}, required:['path']}`; `tools/call` → `{content:[{type:'text', text}], isError:false}`; unknown method → -32601; parse error → -32700. Handlers default to real core modules; tests inject fakes. Logs to stderr only.

## Rules for all agents
- Only create/modify files you own (do not touch package.json).
- Zero external deps; Node builtins + existing files only.
- Tests deterministic, offline, never touch `fixtures/` in place (copy to temp dir).
- Run `node --test test/<your>.test.js` and make it pass before finishing.
- Report back: files created, test command + pass counts, open issues.
