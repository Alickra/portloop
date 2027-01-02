# PortLoop

**Migrate a Fabric mod to Minecraft 26.x and prove it still runs — one CLI, zero dependencies.**

Minecraft 26.1 was the first unobfuscated release, Fabric retired Yarn for Mojang mappings, and 26.2 moved rendering to Blaze3D. Every Fabric mod needs porting on a quarterly cadence. PortLoop chains the mechanical migration, a readable migration report, headless build verification, failure triage, and an MCP server so coding agents can drive the whole loop.

```
scan  →  migrate  →  report  →  verify  →  triage
```

## Quick start

```bash
# Node >= 20, no install needed
git clone https://github.com/Alickra/portloop && cd portloop

node bin/portloop.js scan    fixtures/legacy-1.21-mod
node bin/portloop.js migrate /path/to/your-mod
node bin/portloop.js report  /path/to/your-mod --out report.md
node bin/portloop.js verify  /path/to/your-mod
```

Or install the binary: `npm link` → `portloop scan .`

## Commands

| Command | What it does |
|---|---|
| `portloop scan <dir> [--target 26.4] [--json]` | Read-only audit: build script, mappings, Java 25, Gradle wrapper, Loader, Fabric API renames in source, mixin compatibility level, access widener header, raw OpenGL, mod metadata. Exit 1 when errors exist. |
| `portloop migrate <dir> [--target 26.4] [--dry-run] [--json]` | Applies the mechanical 26.x migration: `fabric-loom` plugin id, drops Yarn, `modImplementation`→`implementation`, `remapJar`→`jar`, Java 25, Gradle/Loader/Loom/Fabric API versions, `fabric.mod.json` deps, mixin `JAVA_25`, access widener `official`, safe Fabric API renames, and safe Yarn-era vanilla class renames. Idempotent, atomic writes. Anything unsafe is listed under `manual` — no silent guesses. |
| `portloop report <dir> [--out <file>]` | Markdown migration report: project table, issues by severity with file:line, changes applied, manual checklist, next steps. |
| `portloop verify <dir> [--skip-build] [--run-gametest] [--timeout 600]` | Runs `<gradlew> build` (and optionally `runGameTest`) headless, then triages failures to file:line: compile, dependency, mixin, Java version, network, test. |
| `portloop mcp` | Starts a stdio MCP server exposing `portloop_scan`, `portloop_migrate`, `portloop_verify`, `portloop_report` to coding agents. |

`--json` prints machine-readable JSON to stdout and nothing else.

## What migrate fixes automatically (Fabric 26.1 → 26.4)

- Loom plugin id: `fabric-loom` / `fabric-loom-remap` → `net.fabricmc.fabric-loom`
- Removes Yarn `mappings` line; switches to Mojang mappings
- `modImplementation` → `implementation`, `modCompileOnly` → `compileOnly`, `modApi` → `api`, `modLocalRuntime`/`modRuntimeOnly`
- `remapJar` → `jar`
- Java 21 → Java 25 (`options.release`, `JavaVersion.VERSION_25`)
- `gradle.properties`: `minecraft_version`, `loader_version`, `loom_version`, Fabric API version, removes `yarn_mappings`
- `gradle-wrapper.properties`: recommended Gradle for the target (26.4 → 9.8.0)
- `fabric.mod.json`: `depends.fabric` → `depends["fabric-api"]`, `java >=25`, `minecraft ~<target>`, `fabricloader >=<recommended>`
- Mixin config `compatibilityLevel: JAVA_21` → `JAVA_25`
- Access widener header `named` → `official`
- Fabric API 26.1 renames from the official porting guide: 140 class renames + 139 member renames, applied only where the owning class is unambiguous
- Yarn-era vanilla classes → Mojang-mapped 26.x names from the shared 33-class table: imports and fully-qualified names are rewritten directly; simple names only when the file imports the old class and the new simple name is not already bound (otherwise the class is left for `manual`)

## What it leaves to you (manual checklist)

- Yarn-era vanilla member/field names (e.g. `world.getRegistryKey()`, `mc.world`) and class uses under wildcard/static imports — the class table cannot prove those
- Raw OpenGL / LWJGL calls when targeting 26.2+ (migrate to Blaze3D)
- Removed Fabric API modules (`fabric-convention-tags-v1`, `fabric-loot-api-v2`, `HudRenderCallback`)
- Mixin-heavy code where a rename cannot be proven safe

## MCP server

Add to any MCP client config:

```json
{
  "mcpServers": {
    "portloop": {
      "command": "node",
      "args": ["/absolute/path/to/portloop/bin/portloop.js", "mcp"]
    }
  }
}
```

Tools: `portloop_scan({path, target})`, `portloop_migrate({path, target, dryRun})`, `portloop_verify({path, target})`, `portloop_report({path, target})`. Logs go to stderr; stdout is newline-delimited JSON-RPC 2.0.

## Development

```bash
node --test             # all tests, offline
node --test test/migrate.test.js
```

```
bin/portloop.js        CLI entry
src/cli.js             argument parsing, output, exit codes
src/core/versions.js   version KB (Loom/Gradle/Loader/Java/Fabric API per MC version)
src/core/project.js    project reader (gradle, wrapper, mod.json, sources)
src/core/scan.js       read-only audit
src/core/migrate.js    migration engine + manual checklist
src/core/vanilla-renames.js  shared Yarn-era vanilla class table (scan PL017 + migrate)
src/core/report.js     markdown report
src/core/verify.js     gradle runner
src/core/triage.js     failure classification
src/mcp/server.js      stdio MCP server
src/data/              official Fabric API 26.1 rename dataset
fixtures/              legacy 1.21.11 and modern 26.4 reference mods
```

Design contract: [docs/ARCH.md](docs/ARCH.md). Video production brief: [docs/FlovaKoda-宣传视频制作单.md](docs/FlovaKoda-宣传视频制作单.md).

## Verified

Test, scan and migrate numbers below were re-run on 2027-01-02; the real-Gradle rows are from the 2026-12-29 verification (Gradle 9.8.0 + Temurin JDK 25.0.5.1).

| Check | Result |
|---|---|
| `npm test` (167 tests, offline) | 167 pass, 0 fail |
| `scan fixtures/modern-26.4-mod` | `ok: true`, 0 errors / 0 warnings |
| `scan fixtures/legacy-1.21-mod` | `ok: false`, 32 errors / 5 warnings |
| `migrate` on a legacy copy | 49 changes in 9 files; 1 manual follow-up (`world.getRegistryKey()`) |
| `scan` after `migrate` | 32 → 0 errors |
| Real Gradle 9.8.0 + Temurin JDK 25.0.5.1 build of `fixtures/modern-26.4-mod` | `BUILD SUCCESSFUL`, `modern-mod-1.0.0.jar` produced |
| `verify` on the 26.4 fixture (warm cache) | `detect` + `build` PASS in ~9.4 s |
| `verify` on a migrated legacy copy | FAIL → triaged as `dependency` (stale `modmenu:11.0.3` for 1.21.x) with coordinates listed |

## Data sources

- Fabric blog: [26.1](https://fabricmc.net/2026/03/14/261.html), [26.2](https://fabricmc.net/2026/06/15/262.html), [26.3](https://fabricmc.net/2026/09/15/263.html), [26.4](https://fabricmc.net/2026/12/08/264.html)
- Fabric docs: [Porting to 26.1](https://docs.fabricmc.net/26.1.2/develop/porting/), [Fabric API 26.1 renames](https://docs.fabricmc.net/26.1.2/develop/porting/fabric-api)
- Version snapshots from maven.fabricmc.net and meta.fabricmc.net, retrieved 2026-12-29

## Limits

- Version table is a snapshot (26.4 era); update `src/core/versions.js` when Fabric bumps recommended versions
- Loom is pinned to the actual published patch versions from `maven.fabricmc.net` (26.4 → 1.19.7, 26.3/26.2 → 1.17.21, 26.1 → 1.15.5, 1.21.11 → 1.14.10), not the minor version named in blog posts
- `verify` runs your Gradle build; the first run downloads Gradle/Minecraft dependencies
- `verify` requires JDK 25 for 26.x targets (26.1+ requires Java 25 minimum)
- The Yarn→Mojmap helper table covers 33 class renames only; member renames and wildcard/static-import class uses stay in `manual` by design
- PortLoop does not guarantee a 100% automatic port — it removes the mechanical work and tells you exactly what is left

## License

MIT
