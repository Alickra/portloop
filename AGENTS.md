# AGENTS.md

> 维护协议：本文件由 AI 在每次任务收尾时自动更新（无需用户提醒）——新修 bug、未修问题、新踩的坑、状态变化写回对应章节。规则：稳定编号只追加不覆盖、已废弃标日期、合并重复、不贴大段日志、总行数 ≤400。

## 项目
PortLoop：把 Fabric 模组迁移到 Minecraft 26.x 并验证仍能运行的 CLI + MCP server，面向 Fabric 模组作者与整合包作者。
技术栈：Node.js 20+ ESM，零运行时依赖，`node --test`。运行环境：Node 24.22（本机）/ CI 矩阵 Node 20、22。包管理器：npm（无第三方包）。

## 常用命令
| 场景 | 命令 |
|---|---|
| 安装依赖 | 无需安装（零依赖）；`git clone` 后直接运行 |
| 本地运行 | `node bin/portloop.js scan fixtures/legacy-1.21-mod` |
| 全量测试 | `node --test test/`（`portloop/` 目录下） |
| 单测 | `node --test test/migrate.test.js`（同理 scan/report/verify/triage/cli/mcp） |
| 构建 | 无构建步骤（纯 ESM） |
| 链接全局命令 | `npm link` → `portloop scan .` |
| CI | GitHub Actions `.github/workflows/ci.yml`（ubuntu/windows × node 20/22） |

## 完成定义（DoD）
1. `node --test test/` 全绿
2. 新逻辑有对应离线测试（不得调用真实 Gradle/网络；verify 用 fake `spawnImpl`）
3. `node bin/portloop.js scan fixtures/modern-26.4-mod --json` 输出 `ok: true`
4. 涉及 CLI 输出的改动同步更新 `README.md`

## 目录地图
- `bin/` CLI 入口（薄壳，只调 `src/cli.js`）
- `src/cli.js` 参数解析、输出、退出码
- `src/core/` 核心模块：`versions.js`（版本知识库）、`project.js`（工程读取）、`vanilla-renames.js`（Yarn→Mojmap 类名共享表）、`scan.js`、`migrate.js`、`report.js`、`verify.js`、`triage.js`
- `src/mcp/server.js` stdio MCP server（4 个工具）
- `src/data/fabric-api-26.1-renames.json` 官方 Fabric API 26.1 重命名数据集（140 类 + 139 成员），只读
- `fixtures/legacy-1.21-mod`、`fixtures/modern-26.4-mod` 测试夹具，**禁止原地修改**（测试必须复制到临时目录）
- `test/` `node --test` 测试
- `docs/ARCH.md` 模块契约（改接口先改它）；`docs/FlovaKoda-宣传视频制作单.md` 宣发视频提示词

## 代码约定
- 纯 ESM，零运行时依赖；只用 Node 内置模块。
- 所有函数返回结构化对象（参考 `docs/ARCH.md` 契约），CLI 层负责格式化；核心模块不 `console.log`。
- 文件写入走原子写（tmp + rename），`dryRun`/`write:false` 不得落盘。
- 测试必须离线：`verifyProject` 注入 fake `spawnImpl`；不得启动真实 Gradle 或访问网络。
- 写 Java 源码重命名必须保守：只改能证明归属的标识符，其余进 `manual` 清单，禁止臆测。

## 禁止事项
- 不得修改 `fixtures/` 下任何文件（测试先 `fs.cpSync` 到 `os.tmpdir()`）。
- 不得引入 npm 依赖（保持零依赖是卖点）。
- 不得伪造 benchmark / 测试通过数；README 里数字必须是实测输出。
- 不得绕过或删除已有测试。
- `src/data/fabric-api-26.1-renames.json` 不得手工改，只能按 W-02 重新生成。

## 流程（Workflows）

### W-01 本地开发与测试
1. `cd portloop`
2. 改 `src/core/<module>.js` + `test/<module>.test.js`
3. `node --test test/<module>.test.js` 单跑 → `node --test test/` 全跑
4. 夹具冒烟：`node bin/portloop.js scan fixtures/legacy-1.21-mod`、`node bin/portloop.js scan fixtures/modern-26.4-mod`

### W-02 升级版本知识库（新 MC 版本发布时）
1. 抓 Fabric blog（fabricmc.net/blog）与 `maven.fabricmc.net` / `meta.fabricmc.net` 元数据确认 Loom / Gradle / Loader / Fabric API / Java 版本
2. 更新 `src/core/versions.js` 的 `VERSIONS` 与 `LATEST_TARGET`
3. 如 Fabric API 有重命名，重新生成 `src/data/fabric-api-26.1-renames.json`（来源：https://docs.fabricmc.net/26.1.2/develop/porting/fabric-api + 官方 IDEA 迁移映射 XML https://docs.fabricmc.net/assets/develop/porting/fabric-api-26-1-migration-map.xml）
4. 同步 `fixtures/modern-26.4-mod` 参考版本，跑全量测试

### W-03 发布前检查
1. `node --test test/` 全绿
2. `node bin/portloop.js --help`、`--version`、`scan` / `migrate --dry-run` / `report` / `verify --skip-build` 冒烟
3. 按 `docs/FlovaKoda-宣传视频制作单.md` 录 6 段素材 → FlovaKoda 生成视频
4. 按上级目录 `docs/宣发作战包.md` 发布

## Bug 台账

### 已修复
| 编号 | 现象 | 根因 | 修复位置 | 验证方式 | 日期 |
|---|---|---|---|---|---|
| BUG-001 | verify.js 在 Windows 上 shell:false 直接 spawn `gradlew.bat` 抛 EINVAL | Node >=20 拒绝直接 spawn .bat/.cmd；cmd.exe /c 外层引号被吞 | `src/core/verify.js` `isBatchFile`/`cmdInvocation` 改走 `cmd.exe /d /s /c` + windowsVerbatimArguments | `test/verify.test.js` windows .bat 用例 + 临时目录假 gradlew.bat 真 spawn 冒烟 | 2026-12-29 |
| BUG-002 | 子进程 SIGTERM 后以 exit 0 退出时超时被误判成功 | 只看 exitCode 未看 terminated 标记 | `src/core/verify.js` terminated/timedOut 参与 ok 判定 + KILL_GIVE_UP_MS 硬兜底 | `test/verify.test.js` timeout 三用例 | 2026-12-29 |
| BUG-003 | Gradle 通用失败行 "Execution failed for task :compileJava" 被误归为 compile | compile 规则过宽，命中通用失败行 | `src/core/triage.js` compile 必须出现真实编译诊断；dependency 排除 Mixin 行；network 处理 wrapper 下载失败 | `test/triage.test.js` 优先级用例；55/55 | 2026-12-29 |
| BUG-004 | 首次派发的 Agent A 运行中断导致 `src/core/migrate.js` 未落盘（仍为 stub） | 上游流中断（Upstream stream ended without a terminal response event） | 重派 Agent A2 接替，`src/core/migrate.js` 完整实现 | `node --test` 166/166（含 migrate 14 + integration 8） | 2026-12-29 |
| BUG-005 | 版本表的 Loom 写的是博文里的 minor 版本（1.19/1.17/1.15/1.14），Gradle 解析插件 `net.fabricmc.fabric-loom:1.19` 报 not found | maven.fabricmc.net 只发布补丁版本（1.19.7/1.17.21/1.15.5/1.14.10），无 1.19 的 marker | `src/core/versions.js` 改为实际发布补丁版；夹具 `modern-26.4-mod/gradle.properties` 改 `loom_version=1.19.7`；相关测试同步 | 真实 Gradle 9.8.0 + Temurin JDK 25 构建 26.4 夹具 `BUILD SUCCESSFUL`，产出 `modern-mod-1.0.0.jar` | 2026-12-29 |
| BUG-006 | 文档/制作单写「195 项 Fabric API 重命名」与实际数据集不符 | 140 类 + 139 成员 = 279，195 是误算 | `README.md`、`docs/ARCH.md`、`docs/FlovaKoda-宣传视频制作单.md` 统一为 140 类 + 139 成员 / 279 条 | 与 `src/data/fabric-api-26.1-renames.json` 实测计数一致 | 2026-12-29 |
| BUG-007 | Yarn 时代 vanilla 类名（MinecraftClient/ItemGroup/Identifier 等）不自动改，迁移后留 10 个 PL017 | migrate 只做 manual 检测，未复用 scan 已有的 Yarn 类名表 | 抽出 `src/core/vanilla-renames.js` 供 scan/migrate 共用；migrate 对 import/限定名直接改名，简单名仅在 import 可证明且目标名未被占用时改，冲突与成员名进 manual | `node --test` 167/167；legacy 迁移 49 changes / 9 files / 1 manual；迁移后 scan 32→0 errors | 2027-01-02 |

### 已知未修复
| 编号 | 现象 | 影响范围 | 当前绕过方式 | 阻塞原因 |
|---|---|---|---|---|
| ISSUE-001 | 真实 Gradle `verify` 只在临时目录 /tmp/gradle98 + /tmp/jdk25 下跑通，未写进仓库的 wrapper | 用户机器若没有 JDK 25 / Gradle 需自备 | 文档写明 26.x 需要 JDK 25；`verify` 找不到 gradle 时给出 `gradle wrapper --gradle-version 9.8.0` 提示 | 不引入 150MB 二进制进仓库 |
| ISSUE-002 | Yarn 时代 vanilla 成员名（`world.getRegistryKey()`、`mc.world` 等）不自动改 | 类名已由 BUG-007 自动迁移；成员名仍需人工 | 按 migrate 的 `manual` 清单逐项处理 | 成员级映射需要宿主类证明，未纳入 33 类名表 |
| ISSUE-003 | 版本表为 2026-12-29 快照，Fabric 推荐版本变化后需手动更新 | 新版本 MC 发布后 `versions.js` 过期 | 按 W-02 更新 | 待新版本发布 |
| ISSUE-004 | 迁移后 `fabric.mod.json` 的 `depends.fabric` 因已有 `fabric-api` 而被删除，若原本只有 `fabric` 会在 `scan` 中同时报 PL009；BUG-007 后 legacy 迁移后 `scan` 为 0 error | 低 | 无 | 已按预期工作，待确认是否需要把 `fabric` 值迁移为 `fabric-api`（当前逻辑：有 fabric-api 则删 fabric，无则改名） |
| ISSUE-005 | `modmenu:11.0.3`（1.21.x）在迁移后真实构建报 dependency 失败 → triage 正确识别为 dependency | 说明迁移不会帮你升级第三方 mod 依赖 | triage hints 提示检查坐标；需手动升到 26.4 兼容版本 | 属设计边界，非 bug |

## 踩过的坑
- **PIT-001** Windows Node 20+ `spawn('x.bat', ..., {shell:false})` 直接 EINVAL → 以为 EINVAL 是偶发 → 正确做法：.bat/.cmd 走 `cmd.exe /d /s /c` + `windowsVerbatimArguments:true`。
- **PIT-002** 测试桩"挂死"的假子进程被 SIGKILL 后不发 exit/close，Promise 永不 settle → 忘记加硬超时兜底 → 正确做法：verify.js 用 KILL_GIVE_UP_MS 强制结束并测试耗时上限。
- **PIT-003** Windows 上用 `platform:'linux'` 测 PATH 时临时目录盘符冒号被当作 PATH 分隔符 → findGradle 返回错路径 → 正确做法：测试剥掉盘符再断言 basename + source。
- **PIT-004** 用 bash heredoc 写含反引号 / `${}` 的 `docs/ARCH.md` 被 shell 提前展开且被 `EOF` 提前截断 → heredoc 内容混入模板字符串 → 正确做法：含反引号与模板字符串的文档一律用 Write 工具写，不用 heredoc。

## 当前状态
- [x] 核心基础层：`versions.js`（Loom 用 maven 实际补丁版）、`project.js`、`src/data/fabric-api-26.1-renames.json`、两个夹具、`docs/ARCH.md` 契约
- [x] Agent D：CLI + MCP server（`src/cli.js`、`bin/portloop.js`、`src/mcp/server.js`）— 48/48 测试通过
- [x] Agent C：verify + triage（`src/core/verify.js`、`src/core/triage.js`）— 55/55 测试通过
- [x] Agent B：scan + report（`src/core/scan.js`、`src/core/report.js`、`test/scan.test.js`、`test/report.test.js`）— 41/41 测试通过；modern 0 error、legacy 32 error / 5 warn
- [x] Agent A2：migrate（`src/core/migrate.js`、`test/migrate.test.js`）— 测试通过；legacy 副本迁移经 BUG-007 后为 49 changes / 9 files / 1 manual
- [x] 集成：`npm test` = `node --test` **167/167 全绿**（2027-01-02 复测）；`test/integration.test.js` 8 用例（CLI 端到端 + MCP + scan→migrate→scan 错误 32→0）
- [x] Yarn→Mojmap 类名自动迁移（2027-01-02，BUG-007）：legacy 迁移 49 changes / 9 files / 1 manual（仅剩 `world.getRegistryKey()`）；无 Yarn 类名时行为不变
- [x] 真实 Gradle 冒烟：Gradle 9.8.0 + Temurin JDK 25 构建 `modern-26.4-mod` `BUILD SUCCESSFUL`（产出 jar）；`portloop verify` 在 26.4 夹具 PASS（~9.4s），在迁移后 legacy 副本 FAIL→triage=dependency（`modmenu:11.0.3` 过期）
- [x] 文档数字修正：重命名 140 类 + 139 成员 = 279；检测规则 22 条（PL001–PL022）；README 加「Verified」表（2026-12-29 真机构建 + 2027-01-02 复测）
- [x] GitHub 仓库已创建并推送：https://github.com/Alickra/portloop（public，Release v0.1.0，CI 4/4 全绿）
- [ ] FlovaKoda 视频：按 `docs/FlovaKoda-宣传视频制作单.md` 录 6 段素材并生成成片

**下一步（按优先级）**
1. 用户按制作单录 6 段真实素材（`01-before` … `06-after`）→ 粘贴 FlovaKoda 提示词生成 16:9 主片 + 9:16 切片
2. 建 GitHub 仓库（`git init`、首 commit、推远端），把 README 里的 `<this repo>` 链接替换为真实地址
3. 按根目录 `docs/宣发作战包.md` 执行发布日（D0）流程
